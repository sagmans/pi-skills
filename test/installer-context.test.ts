import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import installPiSkills from "../index.ts";
import { PI_SKILLS_WIDGET_KEY } from "../src/widget.ts";
import {
	emit,
	type FakePi,
	fakeCtx,
	fakePi,
	fakeUI,
	piSkillsCommand,
	setupWithDiscoveredSkill,
	setupWithQueuedSkill,
	TEMP_SKILL_NAME,
} from "./installer-harness.ts";

type ContextResult = {
	messages?: Array<{ role: string; content: string }>;
};

async function runContextMessages(
	pi: FakePi,
	ctx: ExtensionContext,
	content = "hi",
): Promise<Array<{ role: string; content: string }> | undefined> {
	const result = (await emit(pi, "context", { messages: [{ role: "user", content }] }, ctx)) as
		| ContextResult
		| undefined;
	return result?.messages;
}

async function assertStaleSnapshotClearedOn(
	eventName: "session_start" | "session_shutdown",
	failureMessage: string,
): Promise<void> {
	const { pi, ctx, cleanup } = await setupWithQueuedSkill();
	try {
		const first = await runContextMessages(pi, ctx);
		assert.ok(first, "first context fire must inject");
		await emit(pi, eventName, {}, ctx);
		const second = await runContextMessages(pi, ctx, "next");
		assert.equal(second, undefined, failureMessage);
	} finally {
		cleanup();
	}
}

test("context injects queued skills before the user turn, drains, notifies, and syncs the widget", async () => {
	const { pi, ui, ctx, cleanup } = await setupWithQueuedSkill();
	try {
		assert.ok(
			ui.notifications.some((n) => /Attached injected-test/.test(n.message)),
			"toggle must attach the discovered skill",
		);
		const messages = await runContextMessages(pi, ctx);
		assert.ok(messages, "context must return modified messages");
		assert.equal(messages.length, 2);
		assert.equal(messages[0]?.role, "user");
		assert.match(messages[0]?.content ?? "", /<skill name="injected-test"/);
		assert.equal(messages[1]?.role, "user");
		assert.equal(messages[1]?.content, "hi");
		assert.ok(
			ui.notifications.some((n) => /Injected 1 skill\(s\): injected-test/.test(n.message)),
			"must notify exactly which skills were injected",
		);
		assert.ok(
			ui.widgets.some((w) => w.key === PI_SKILLS_WIDGET_KEY),
			"queue widget must be refreshed after draining",
		);
	} finally {
		await emit(pi, "turn_end", {}, ctx);
		cleanup();
	}
});

test("snapshot lifecycle: re-inject within a turn, cleared at turn_end (one-shot)", async () => {
	const { pi, ui, ctx, cleanup } = await setupWithQueuedSkill();
	try {
		// First fire of the turn: resolve, drain, snapshot, inject, notify.
		const first = await runContextMessages(pi, ctx);
		assert.ok(first);
		const notifiedAfterFirst = ui.notifications.filter((n) =>
			/Injected 1 skill/.test(n.message),
		).length;
		assert.equal(notifiedAfterFirst, 1);

		// Subsequent fire (tool-use sub-request): re-inject from the snapshot,
		// with no new drain or notify.
		const second = await runContextMessages(pi, ctx);
		assert.ok(second, "subsequent fire must re-inject from the snapshot");
		assert.match(second[0]?.content ?? "", /<skill name="injected-test"/);
		const notifiedAfterSecond = ui.notifications.filter((n) =>
			/Injected 1 skill/.test(n.message),
		).length;
		assert.equal(notifiedAfterSecond, 1, "subsequent fire must not re-notify");

		// turn_end drops the snapshot; the next turn with an empty queue passes through.
		await emit(pi, "turn_end", {}, ctx);
		const third = await runContextMessages(pi, ctx, "next");
		assert.equal(third, undefined, "after turn_end with an empty queue, context passes through");
	} finally {
		cleanup();
	}
});

test("snapshot lifecycle: session_start clears stale pending injection", async () => {
	await assertStaleSnapshotClearedOn(
		"session_start",
		"reload/session start must not leak stale pending skills",
	);
});

test("snapshot lifecycle: session_shutdown clears stale pending injection", async () => {
	await assertStaleSnapshotClearedOn(
		"session_shutdown",
		"shutdown must not leak stale pending skills",
	);
});

test("input handler strips known $refs, feeds the shared queue, and transforms the text", async () => {
	const { pi, ui, ctx, cleanup } = await setupWithDiscoveredSkill("concise");
	try {
		const cmd = piSkillsCommand(pi);
		await cmd.handler("clear", ctx); // hermetic: start from an empty queue

		const res = (await emit(
			pi,
			"input",
			{ text: "$concise explain this", source: "interactive" },
			ctx,
		)) as {
			action: string;
			text?: string;
		};
		assert.equal(res.action, "transform");
		assert.equal(res.text, "explain this");

		// The stripped reference must have fed the same queue the picker uses.
		await cmd.handler("list", ctx);
		assert.match(ui.notifications.at(-1)?.message ?? "", /Attached \(1\): concise/);
	} finally {
		cleanup();
	}
});

test("input handler leaves unknown $NAME text literal", async () => {
	const { pi, ctx, cleanup } = await setupWithDiscoveredSkill("concise");
	try {
		const res = (await emit(
			pi,
			"input",
			{ text: "run echo $HOME", source: "interactive" },
			ctx,
		)) as {
			action: string;
		};
		assert.equal(res.action, "continue");
	} finally {
		cleanup();
	}
});

test("input handler passes prompts without $refs through unchanged", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const ctx = fakeCtx(ui);
	const cmd = piSkillsCommand(pi);
	await cmd.handler("clear", ctx);

	const res = (await emit(
		pi,
		"input",
		{ text: "just a normal prompt", source: "interactive" },
		ctx,
	)) as {
		action: string;
	};
	assert.equal(res.action, "continue");

	await cmd.handler("list", ctx);
	assert.match(ui.notifications.at(-1)?.message ?? "", /No skills attached/);
});

test("context notifies missing and does not throw when a queued skill file becomes unreadable", async () => {
	const { pi, ui, ctx, cleanup } = await setupWithQueuedSkill();
	try {
		// Simulate the skill file vanishing between queueing and injection.
		const cwd = ctx.cwd;
		assert.ok(cwd, "test context must include a working directory");
		const skillFile = join(cwd, ".pi", "skills", TEMP_SKILL_NAME, "SKILL.md");
		rmSync(skillFile, { force: true });

		// Must not throw; resolves to missing, notifies, and passes messages through.
		const res = await runContextMessages(pi, ctx);
		assert.equal(res, undefined, "unreadable skill must not inject and must pass through");
		assert.ok(
			ui.notifications.some((n) => /Skill not found, skipped: injected-test/.test(n.message)),
			"must notify the missing/unreadable skill",
		);
	} finally {
		await emit(pi, "turn_end", {}, ctx);
		cleanup();
	}
});

test("context notifies missing when a queued skill is absent from the index after reload", async () => {
	const { pi, ui, ctx, cleanup } = await setupWithQueuedSkill();
	try {
		// Reload the index against an empty project so the previously queued
		// skill is no longer in the index.
		const emptyCwd = mkdtempSync(join(tmpdir(), "pi-skills-reloaded-"));
		try {
			mkdirSync(join(emptyCwd, ".pi"), { recursive: true });
			const reloadedCtx = fakeCtx(ui, false, emptyCwd);
			await emit(pi, "session_start", {}, reloadedCtx);
		} finally {
			rmSync(emptyCwd, { recursive: true, force: true });
		}

		const res = await runContextMessages(pi, ctx);
		assert.equal(res, undefined, "missing skill must not inject");
		assert.ok(
			ui.notifications.some((n) => /Skill not found, skipped: injected-test/.test(n.message)),
			"must notify the missing skill",
		);
	} finally {
		await emit(pi, "turn_end", {}, ctx);
		cleanup();
	}
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import installPiSkills from "../index.ts";
import { emit, fakeCtx, fakePi, fakeUI, piSkillsCommand } from "./installer-harness.ts";

test("installer registers the /pi-skills command without throwing", () => {
	const pi = fakePi();
	assert.doesNotThrow(() => installPiSkills(pi as unknown as ExtensionAPI));
	assert.ok(pi.commands.has("pi-skills"));
});

test("session_start registers the $-skill autocomplete provider when hasUI", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const ctx = fakeCtx(ui, true); // hasUI=true exercises the UI registration block
	await emit(pi, "session_start", {}, ctx);
	assert.equal(ui.autocompleteFactories.length, 1, "must register the provider exactly once");
	assert.equal(ui.editorFactories.length, 1, "must install the editor shim exactly once");
	// The factory must stack `$` onto the base provider's trigger characters so
	// the editor auto-triggers skill completion on `$`.
	const base = {
		triggerCharacters: ["/", "@"],
		getSuggestions: async () => null,
		applyCompletion: () => null,
	};
	const wrapped = ui.autocompleteFactories[0](base) as { triggerCharacters?: string[] };
	assert.ok(wrapped.triggerCharacters?.includes("$"), "$ must be a trigger character");
});

test("session_start re-registers after resetExtensionUI clears wrappers (reload regression)", async () => {
	// Models /reload: Pi's resetExtensionUI (a beforeSessionInvalidate hook)
	// empties autocompleteProviderWrappers, then session_start re-fires. The
	// provider must be re-registered even if module-level state survived the
	// reload — a stale `registered` gate here would silently drop `$`-completion.
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui1 = fakeUI();
	await emit(pi, "session_start", {}, fakeCtx(ui1, true));
	assert.equal(ui1.autocompleteFactories.length, 1, "first session registers");
	// Fresh UI == wrappers cleared by resetExtensionUI before the next session.
	const ui2 = fakeUI();
	await emit(pi, "session_start", {}, fakeCtx(ui2, true));
	assert.equal(ui2.autocompleteFactories.length, 1, "must re-register after wrappers cleared");
	assert.equal(ui2.editorFactories.length, 1, "must reinstall editor shim after reset");
});

test("session_start wraps an existing editor component instead of replacing it", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const previousFactory = () => ({ previous: true });
	const ui = fakeUI(previousFactory);
	await emit(pi, "session_start", {}, fakeCtx(ui, true));
	assert.equal(
		ui.editorFactories[0],
		previousFactory,
		"pre-existing editor factory remains recorded",
	);
	assert.equal(
		ui.editorFactories.length,
		2,
		"pi-skills must install a wrapper factory after the previous one",
	);
	assert.notEqual(
		ui.editorFactories[1],
		previousFactory,
		"wrapper factory must not be the previous factory itself",
	);
});

test("context with an empty queue passes messages through unchanged", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	// No skills attached: the handler must not inject or notify.
	const res = await emit(
		pi,
		"context",
		{ messages: [{ role: "user", content: "hi" }] },
		fakeCtx(ui),
	);
	assert.equal(res, undefined);
	assert.equal(ui.notifications.length, 0);
});

test("/pi-skills with no skill index reports empty queue", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const cmd = piSkillsCommand(pi);
	await cmd.handler("list", fakeCtx(ui));
	assert.match(ui.notifications[0]?.message ?? "", /No skills attached/);
});

test("/pi-skills toggle warns when skill is unknown", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const cmd = piSkillsCommand(pi);
	await cmd.handler("ghost", fakeCtx(ui));
	assert.equal(ui.notifications[0]?.type, "warning");
	assert.match(ui.notifications[0]?.message ?? "", /Unknown skill: ghost/);
});

test("/pi-skills clear notifies and syncs the widget", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const cmd = piSkillsCommand(pi);
	await cmd.handler("clear", fakeCtx(ui));
	assert.match(ui.notifications[0]?.message ?? "", /cleared/);
	// setWidget called with undefined content to clear the indicator.
	assert.ok(ui.widgets.some((w) => w.content === undefined));
});

test("/pi-skills help shows usage", async () => {
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const cmd = piSkillsCommand(pi);
	await cmd.handler("help", fakeCtx(ui));
	assert.match(ui.notifications[0]?.message ?? "", /Ctrl\+X k/);
});

test("session_start surfaces skill diagnostics without throwing", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-skills-bad-"));
	try {
		const skillDir = join(tmp, ".pi", "skills", "bad-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: bad-skill\n---\nMissing description.\n");
		const pi = fakePi();
		installPiSkills(pi as unknown as ExtensionAPI);
		const ui = fakeUI();
		await emit(pi, "session_start", {}, fakeCtx(ui, false, tmp));
		assert.ok(ui.notifications.some((n) => /skill warning\(s\)/.test(n.message)));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

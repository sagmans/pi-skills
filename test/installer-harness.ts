import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import installPiSkills from "../index.ts";

export interface FakeUI {
	notifications: Array<{ message: string; type?: string }>;
	widgets: Array<{ key: string; content: unknown; options: unknown }>;
	autocompleteFactories: Array<(current: unknown) => unknown>;
	editorFactories: unknown[];
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setWidget(key: string, content: unknown, options?: unknown): void;
	addAutocompleteProvider(factory: (current: unknown) => unknown): void;
	getEditorComponent(): unknown;
	setEditorComponent(factory: unknown): void;
}

export type InputHandler = (event: unknown, ctx: ExtensionContext) => unknown;
export type FakeCommand = {
	description?: string;
	handler: (a: string, ctx: ExtensionContext) => unknown;
};

export interface FakePi {
	handlers: Map<string, InputHandler[]>;
	commands: Map<string, FakeCommand>;
	events: {
		emit(e: string, p?: unknown): void;
		on(e: string, h: (p?: unknown) => void): () => void;
	};
	on(event: string, handler: InputHandler): void;
	registerCommand(name: string, command: FakeCommand): void;
}

export const TEMP_SKILL_NAME = "injected-test";

export function fakeUI(initialEditorFactory?: unknown): FakeUI {
	const notifications: Array<{ message: string; type?: string }> = [];
	const widgets: Array<{ key: string; content: unknown; options: unknown }> = [];
	const autocompleteFactories: Array<(current: unknown) => unknown> = [];
	const editorFactories: unknown[] = initialEditorFactory ? [initialEditorFactory] : [];
	return {
		notifications,
		widgets,
		autocompleteFactories,
		editorFactories,
		notify: (message, type) => notifications.push({ message, type }),
		setWidget: (key, content, options) => widgets.push({ key, content, options }),
		addAutocompleteProvider: (factory) => autocompleteFactories.push(factory),
		getEditorComponent: () => editorFactories.at(-1),
		setEditorComponent: (factory) => editorFactories.push(factory),
	};
}

export function fakeCtx(ui: FakeUI, hasUI = true, cwd = process.cwd()): ExtensionContext {
	return {
		cwd,
		hasUI,
		ui: ui as unknown as ExtensionContext["ui"],
		isProjectTrusted: () => true,
	} as ExtensionContext;
}

export function fakePi(): FakePi {
	const handlers = new Map<string, InputHandler[]>();
	const commands = new Map<string, FakeCommand>();
	const listeners = new Map<string, Array<(p?: unknown) => void>>();
	return {
		handlers,
		commands,
		events: {
			emit(event, payload) {
				for (const h of listeners.get(event) ?? []) h(payload);
			},
			on(event, handler) {
				const arr = listeners.get(event) ?? [];
				arr.push(handler);
				listeners.set(event, arr);
				return () => {
					listeners.set(
						event,
						(listeners.get(event) ?? []).filter((h) => h !== handler),
					);
				};
			},
		},
		on(event, handler) {
			const arr = handlers.get(event) ?? [];
			arr.push(handler);
			handlers.set(event, arr);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
	};
}

export function piSkillsCommand(pi: FakePi): FakeCommand {
	const command = pi.commands.get("pi-skills");
	assert.ok(command, "pi-skills command must be registered");
	return command;
}

export async function emit(
	pi: FakePi,
	event: string,
	payload: unknown,
	ctx: ExtensionContext,
): Promise<unknown> {
	let result: unknown;
	for (const handler of pi.handlers.get(event) ?? []) {
		const next = await handler(payload, ctx);
		if (next !== undefined) result = next;
	}
	return result;
}

/**
 * Install pi-skills against a temp project containing one discoverable skill
 * and run session_start so the skill is loaded into the index. hasUI=false keeps
 * prefix-keybinding setup out of injection-path notifications.
 */
export async function setupWithDiscoveredSkill(name: string): Promise<{
	pi: FakePi;
	ui: FakeUI;
	ctx: ExtensionContext;
	cleanup: () => void;
}> {
	const tmp = mkdtempSync(join(tmpdir(), "pi-skills-it-"));
	mkdirSync(join(tmp, ".pi", "skills", name), { recursive: true });
	writeFileSync(
		join(tmp, ".pi", "skills", name, "SKILL.md"),
		`---\nname: ${name}\ndescription: test skill\n---\nDo the test thing.\n`,
	);
	const pi = fakePi();
	installPiSkills(pi as unknown as ExtensionAPI);
	const ui = fakeUI();
	const ctx = fakeCtx(ui, false, tmp);
	await emit(pi, "session_start", {}, ctx);
	return { pi, ui, ctx, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** Queue the temp skill via `/pi-skills toggle`. */
export async function setupWithQueuedSkill(): Promise<{
	pi: FakePi;
	ui: FakeUI;
	ctx: ExtensionContext;
	cleanup: () => void;
}> {
	const setup = await setupWithDiscoveredSkill(TEMP_SKILL_NAME);
	const cmd = piSkillsCommand(setup.pi);
	await cmd.handler(`toggle ${TEMP_SKILL_NAME}`, setup.ctx);
	return setup;
}

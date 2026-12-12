// Self-check: load index.ts with a mock ExtensionAPI and verify toggle behavior.
import assert from "node:assert";
import ext from "./index.ts";

const handlers: Record<string, any> = {};
let commandName = "";
let status: string | undefined;
let active = ["read", "bash", "edit", "write", "search"];
let settings: Record<string, unknown> = {};
const branch: any[] = [];

const pi = {
  getActiveTools: () => active,
  setActiveTools: (tools: string[]) => (active = tools),
  registerCommand: (name: string, opts: any) => {
    commandName = name;
    handlers.command = opts;
  },
  appendEntry: (customType: string) => branch.push({ type: "custom", customType }),
  on: (event: string, fn: Function) => (handlers[event] = fn),
};
const ctx = {
  ui: { setStatus: (_k: string, v?: string) => (status = v) },
  sessionManager: { getBranch: () => branch },
};

ext({ ...pi, getSettings: () => settings } as any);

assert.equal(commandName, "plan", "toggle command registered as /plan");

// session_start: plan mode is ON by default
await handlers.session_start({ reason: "startup" }, ctx);
assert.deepStrictEqual(active, ["read", "bash", "search"], "default ON: edit/write filtered");
assert.equal(status, "plan: ON");

// ON: contract attached as a hidden message on every user turn, not a system section
const onPrompt = {
  messageType: "user",
  systemPromptOptions: { sections: {} as Record<string, string> },
};
const reminder = await handlers.before_agent_start(onPrompt);
assert.equal(reminder.message.customType, "plan-mode-context", "ON: hidden message customType");
assert.equal(reminder.message.display, false, "ON: message hidden");
assert.match(reminder.message.content, /PLAN MODE/);
assert.match(reminder.message.content, /Questions and chat/, "ON: chat mode declared");
assert.doesNotMatch(reminder.message.content, /```plan/, "ON: no fenced plan block asked for");
assert.match(reminder.message.content, /plain plan/, "ON: plan asked in plain prose");
assert.doesNotMatch(reminder.message.content, /assumptions:\n1\./, "ON: numbered rules gone");
assert.equal(onPrompt.systemPromptOptions.sections.plan_mode, undefined, "ON: no system section");
assert.equal(
  await handlers.before_agent_start({ messageType: "custom" }),
  undefined,
  "custom run: no reminder",
);

// ON: write calls blocked, read/bash untouched, history kept
const blocked = await handlers.tool_call({ toolName: "write" });
assert.equal(blocked.block, true, "ON: write blocked");
assert.match(blocked.reason, /edit and write/, "ON: block reason names the tool it hides");
assert.equal(blocked.terminate, true, "ON: blocked write ends the batch");
assert.equal((await handlers.tool_call({ toolName: "edit" })).block, true, "ON: edit blocked");
assert.equal(await handlers.tool_call({ toolName: "bash" }), undefined, "ON: bash allowed");
assert.equal(await handlers.tool_call({ toolName: "read" }), undefined, "ON: read allowed");
assert.equal(
  await handlers.context({ messages: [{ role: "user" }] }),
  undefined,
  "ON: unrelated context untouched",
);

// plans injected by the old fenced version are dropped; other messages untouched
const legacy = await handlers.context({
  messages: [
    { role: "assistant", content: [{ type: "text", text: "proposal\n\n1. do it" }] },
    { customType: "plan-mode-plan", content: "[CURRENT PLAN]\nold body" },
    { role: "user" },
  ],
});
assert.deepStrictEqual(
  legacy.messages,
  [
    { role: "assistant", content: [{ type: "text", text: "proposal\n\n1. do it" }] },
    { role: "user" },
  ],
  "plan: legacy injection dropped, assistant text kept as written",
);
assert.equal(
  await handlers.context({
    messages: [{ role: "assistant", content: [{ type: "text", text: "no plan here" }] }],
  }),
  undefined,
  "plan: plain transcript leaves context alone",
);
const onPruned = await handlers.context({
  messages: [
    { customType: "plan-mode-off", content: "old off" },
    { customType: "plan-mode-context", content: "old on" },
    { role: "user" },
    { customType: "plan-mode-context", content: "new on" },
  ],
});
assert.deepStrictEqual(
  onPruned.messages,
  [{ role: "user" }, { customType: "plan-mode-context", content: "new on" }],
  "ON: stale OFF and ON notices pruned",
);

// toggle OFF: tools restored, status shows OFF, state persisted
await handlers.command.handler("", ctx);
assert.deepStrictEqual(active, ["read", "bash", "search", "edit", "write"], "OFF: restored");
assert.equal(status, "plan: OFF");
assert.equal(branch.at(-1)?.customType, "bareplan-off", "OFF: state entry persisted");

// OFF: explicit notice, stale state pruned, writes allowed again
const offReminder = await handlers.before_agent_start({ messageType: "user" });
assert.equal(offReminder.message.customType, "plan-mode-off", "OFF: explicit notice customType");
assert.equal(offReminder.message.display, false, "OFF: notice hidden");
assert.match(offReminder.message.content, /PLAN MODE OFF/);
assert.equal(
  await handlers.before_agent_start({ messageType: "custom" }),
  undefined,
  "OFF: custom run no notice",
);
const filtered = await handlers.context({
  messages: [
    { customType: "plan-mode-context", content: "old on" },
    { customType: "plan-mode-off", content: "old off" },
    { role: "user" },
    { customType: "plan-mode-off", content: "new off" },
  ],
});
assert.deepStrictEqual(
  filtered.messages,
  [{ role: "user" }, { customType: "plan-mode-off", content: "new off" }],
  "OFF: stale ON/OFF notices pruned, latest OFF kept",
);
assert.equal(await handlers.tool_call({ toolName: "edit" }), undefined, "OFF: writes allowed");

// second ON filters the current tool set again
await handlers.command.handler("", ctx);
assert.deepStrictEqual(active, ["read", "bash", "search"], "second ON: filters again");
assert.equal(branch.at(-1)?.customType, "bareplan-on", "ON: state entry persisted");
const again = await handlers.before_agent_start({ messageType: "user" });
assert.equal(again.message.customType, "plan-mode-context", "second ON: reminder again");
const onAgain = await handlers.context({
  messages: [
    { customType: "plan-mode-off", content: "stale off" },
    { role: "user" },
    { customType: "plan-mode-context", content: "new on" },
  ],
});
assert.deepStrictEqual(
  onAgain.messages,
  [{ role: "user" }, { customType: "plan-mode-context", content: "new on" }],
  "second ON: stale OFF notice dropped",
);

// a new session (empty transcript) turns plan mode back on after an OFF
await handlers.command.handler("", ctx);
assert.deepStrictEqual(active, ["read", "bash", "search", "edit", "write"], "OFF again: restored");
branch.length = 0;
await handlers.session_start({ reason: "new" }, ctx);
assert.deepStrictEqual(active, ["read", "bash", "search"], "new session: plan ON again");
assert.equal(status, "plan: ON");

// a tool another extension adds during plan mode survives turning it off
pi.setActiveTools([...active, "mcp_tool"]);
await handlers.command.handler("", ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search", "mcp_tool", "edit", "write"],
  "OFF: tool added during plan mode kept, write tools back",
);
assert.equal(status, "plan: OFF");

// resume: last state entry ON, transcript restore can start without the write tools at all
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-on" });
active = ["read", "bash", "search"];
await handlers.session_start({ reason: "resume" }, ctx);
assert.deepStrictEqual(active, ["read", "bash", "search"], "resume ON: still filtered while ON");
await handlers.command.handler("", ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search", "edit", "write"],
  "resume ON: OFF restores write tools the snapshot never had",
);
assert.equal(status, "plan: OFF");

// resume: last state entry OFF, session stays off with writes allowed
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-on" });
branch.push({ type: "custom", customType: "bareplan-off" });
await handlers.session_start({ reason: "resume" }, ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search", "edit", "write"],
  "resume OFF: write tools kept",
);
assert.equal(status, "plan: OFF");
assert.equal(await handlers.tool_call({ toolName: "edit" }), undefined, "resume OFF: edit allowed");
assert.equal(
  (await handlers.before_agent_start({ messageType: "user" })).message.customType,
  "plan-mode-off",
  "resume OFF: off notice on next turn",
);

// switch to a session whose last state is OFF disables actively, even when ON in memory
await handlers.command.handler("", ctx);
assert.deepStrictEqual(active, ["read", "bash", "search"], "ON in memory before switch");
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-off" });
await handlers.session_start({ reason: "resume" }, ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search", "edit", "write"],
  "switch to OFF session: write tools back",
);
assert.equal(status, "plan: OFF");

// branch navigation: transcript restore re-adds the write tools while ON
await handlers.command.handler("", ctx);
pi.setActiveTools(["read", "bash", "search", "edit", "write"]);
await handlers.session_tree({}, ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search"],
  "session_tree: write tools removed again while ON",
);
assert.equal(status, "plan: ON");

// branch navigation applies the saved state in both directions
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-off" });
await handlers.session_tree({}, ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search", "edit", "write"],
  "session_tree to OFF branch: write tools back",
);
assert.equal(status, "plan: OFF");
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-on" });
await handlers.session_tree({}, ctx);
assert.deepStrictEqual(
  active,
  ["read", "bash", "search"],
  "session_tree to ON branch: write tools hidden again",
);
assert.equal(status, "plan: ON");

// a write tool left out of the defaultTools setting is not resurrected on /plan off
settings = { defaultTools: ["read", "bash"] };
await handlers.command.handler("", ctx); // OFF
branch.length = 0;
branch.push({ type: "custom", customType: "bareplan-on" });
await handlers.session_start({ reason: "resume" }, ctx); // ON
await handlers.command.handler("", ctx); // OFF again
assert.deepStrictEqual(
  active,
  ["read", "bash", "search"],
  "OFF: edit/write excluded by defaultTools stay excluded",
);
assert.equal(status, "plan: OFF");

// a modifier-only defaultTools still leaves the write tools allowed: pi resolves them
// against the built-in defaults, so -bash must not take edit/write away on /plan off.
// An empty list means no tools in pi, and a malformed one is dropped, never a crash.
for (const [defaultTools, expected] of [
  [["-bash"], ["read", "bash", "search", "edit", "write"]],
  [["+edit"], ["read", "bash", "search", "edit", "write"]],
  [["-write"], ["read", "bash", "search", "edit"]],
  [[], ["read", "bash", "search"]],
  ["read,bash", ["read", "bash", "search"]],
] as [unknown, string[]][]) {
  settings = { defaultTools };
  await handlers.command.handler("", ctx); // ON
  branch.length = 0;
  branch.push({ type: "custom", customType: "bareplan-on" });
  await handlers.session_start({ reason: "resume" }, ctx); // ON again
  await handlers.command.handler("", ctx); // OFF
  assert.deepStrictEqual(
    active,
    [...expected],
    `OFF: defaultTools ${JSON.stringify(defaultTools)} restores the right tools`,
  );
}
settings = {};

console.log("ok — all assertions passed");

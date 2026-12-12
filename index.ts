import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Not a sandbox: bash stays available, so this hides write tools and blocks edit/write
// calls; it does not guarantee read-only against shell commands.
const WRITE_TOOLS = new Set(["edit", "write"]);
const PLAN_ON_TYPE = "plan-mode-context";
const PLAN_OFF_TYPE = "plan-mode-off";
// Last-toggle state, persisted in the session file so session_start can restore it.
const PLAN_ON_ENTRY = "bareplan-on";
const PLAN_OFF_ENTRY = "bareplan-off";

// Keep this contract in English. Only the answer follows the user's language.
const PLAN_CONTRACT = `[PLAN MODE] Read-only. No file changes, no writes through bash. Inspection only.

Changing code: read the code and every caller first, then propose. Stop there; do not implement until approved. If asked to edit anyway: plan mode is read-only, offer /plan.
Questions and chat: answer directly, no proposal.
Code claims: only from files read this session; otherwise say "assumption".
Ambiguous request: ask.

End every change proposal with a plain plan, no code fence and no heading drama: goal, numbered steps, open questions. Rewrite it complete, never append.`;

// OFF needs a positive signal; otherwise the model keeps repeating its earlier plan-mode answers.
const PLAN_OFF_NOTICE = `[PLAN MODE OFF] Plan mode is off for this session. Writes are allowed. Do not claim plan mode is active or ask for approval before editing. If a plan you gave earlier in this session is in the conversation, follow it; otherwise work normally.`;

// Plans injected as hidden messages by the old fenced-block version; dropped on sight.
const LEGACY_PLAN_TYPE = "plan-mode-plan";

export default function (pi: ExtensionAPI) {
  let enabled = false;

  const setStatus = (ctx: ExtensionContext) =>
    ctx.ui.setStatus("bareplan", enabled ? "plan: ON" : "plan: OFF");

  const enable = (ctx: ExtensionContext) => {
    enabled = true;
    pi.setActiveTools(pi.getActiveTools().filter((t) => !WRITE_TOOLS.has(t)));
    setStatus(ctx);
  };

  // A write tool the user's defaultTools setting leaves out stays out on /plan off.
  // Mirrors pi's resolution (dist/core/settings-manager.js: resolveDefaultTools): plain names replace
  // the built-in defaults, an empty or malformed list means no tools, then +name/-name apply in order.
  const configAllows = (tool: string) => {
    const raw = pi.getSettings().defaultTools;
    if (raw === undefined) return true;
    const entries = (Array.isArray(raw) ? raw : []).filter((e) => typeof e === "string");
    const plain = entries.filter((e) => !e.startsWith("+") && !e.startsWith("-"));
    let names =
      plain.length > 0 || entries.length === 0 ? plain : ["read", "bash", "edit", "write"];
    for (const e of entries) {
      if (e === `+${tool}`) names = [...names, tool];
      else if (e === `-${tool}`) names = names.filter((n) => n !== tool);
    }
    return names.includes(tool);
  };

  const disable = (ctx: ExtensionContext) => {
    enabled = false;
    // Add back the write tools the settings still allow, not only the ones this instance removed:
    // a resumed session snapshotted without them, and one another extension removed while plan
    // mode was on, come back too.
    // shortcut: `--tools` modifiers are invisible here and configAllows copies pi's defaultTools
    // resolution instead of calling it; upgrade when ctx exposes either, and follow
    // dist/core/settings-manager.js: resolveDefaultTools if it changes.
    pi.setActiveTools([
      ...new Set([...pi.getActiveTools(), ...[...WRITE_TOOLS].filter((t) => configAllows(t))]),
    ]);
    setStatus(ctx);
  };

  pi.registerCommand("plan", {
    description: "Toggle plan mode (read-only)",
    handler: async (_args, ctx) => {
      pi.appendEntry(!enabled ? PLAN_ON_ENTRY : PLAN_OFF_ENTRY);
      (enabled ? disable : enable)(ctx);
    },
  });

  // Saved state: last /plan entry on the branch, ON when there is none.
  const applySavedState = (ctx: ExtensionContext) => {
    const last = ctx.sessionManager
      .getBranch()
      .findLast(
        (e) =>
          e.type === "custom" &&
          (e.customType === PLAN_ON_ENTRY || e.customType === PLAN_OFF_ENTRY),
      );
    const off = last?.type === "custom" && last.customType === PLAN_OFF_ENTRY;
    (off ? disable : enable)(ctx);
  };

  // Fresh sessions start in plan mode; resumed or switched ones restore the last /plan
  // state from the transcript (custom entries never enter the LLM context).
  pi.on("session_start", async (_event, ctx) => applySavedState(ctx));

  // Branch navigation lands on a branch whose saved state may differ from memory;
  // re-apply it in both directions.
  pi.on("session_tree", async (_event, ctx) => applySavedState(ctx));

  // Hidden per-turn state right after the user prompt: small models follow a
  // reminder next to the request more reliably than a one-time system prompt section.
  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user") return;
    return {
      message: {
        customType: enabled ? PLAN_ON_TYPE : PLAN_OFF_TYPE,
        content: enabled ? PLAN_CONTRACT : PLAN_OFF_NOTICE,
        display: false,
      },
    };
  });

  // State notices: keep only the latest, drop the other state, so a long transcript
  // does not collect one reminder per turn.
  pi.on("context", async (event) => {
    const keep = enabled ? PLAN_ON_TYPE : PLAN_OFF_TYPE;
    const drop = enabled ? PLAN_OFF_TYPE : PLAN_ON_TYPE;
    const state = (m: unknown) => (m as { customType?: string }).customType;
    const lastKeep = event.messages.findLastIndex((m) => state(m) === keep);
    const messages = event.messages.filter((m, i) => {
      const t = state(m);
      if (t === LEGACY_PLAN_TYPE) return false;
      return !((t === keep && i !== lastKeep) || t === drop);
    });
    if (messages.length === event.messages.length) return;
    return { messages };
  });

  // Keep the guarantee when another extension re-enables a write tool or calls it nested.
  pi.on("tool_call", async (event) => {
    if (enabled && WRITE_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: "Plan mode hides edit and write. Present the plan and wait for approval.",
        terminate: true,
      };
    }
  });
}

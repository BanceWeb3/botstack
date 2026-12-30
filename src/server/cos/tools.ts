import "server-only";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { cosApi, type CosCaller } from "~/server/cos/cos-api";

const ref = z.string().min(1).max(100);
const out = (result: Awaited<ReturnType<typeof cosApi>>) =>
  result.ok ? result.data : { error: result.error, status: result.status };

/**
 * The Company OS tools an agent may use: reading is always allowed, each write only with its ability, and
 * Company OS checks the ability again on its side. Writes are attributed to the agent and the member it serves.
 */
export const cosTools = (input: {
  caller: CosCaller;
  abilities: string[];
  member: { id: string; name: string };
  fetcher?: typeof fetch;
}): ToolSet => {
  const call = (
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ) => cosApi(input.caller, method, path, body, input.fetcher).then(out);
  const can = (ability: string) => input.abilities.includes(ability);
  const asked = `asked by ${input.member.name}`;
  const tools: ToolSet = {
    cos_snapshot: tool({
      description:
        "Re-read the live Company OS snapshot: domains, workstreams, people, the open Founder Queue, open escalations and routing rules. Call it again before acting if anything may have changed during this conversation.",
      inputSchema: z.object({}),
      execute: () => call("GET", "snapshot"),
    }),
    cos_find_items: tool({
      description:
        "Search Company OS items (ops work). Filter by status, assignee name, workstream, overdue or text.",
      inputSchema: z.object({
        q: z.string().max(200).optional(),
        status: z
          .enum(["intake", "owned", "in_motion", "blocked", "done"])
          .optional(),
        assignee: z.string().max(100).optional(),
        workstream: z.string().max(100).optional(),
        domain: z.string().max(100).optional(),
        overdue: z.boolean().optional(),
        include_done: z.boolean().optional(),
      }),
      execute: (args) => {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(args))
          if (value === true) query.set(key, "1");
          else if (typeof value === "string" && value !== "")
            query.set(key, value);
        const qs = query.toString();
        return call("GET", `items${qs ? `?${qs}` : ""}`);
      },
    }),
    cos_get_item: tool({
      description:
        "Read one Company OS item with its comments, by key (like OPS-12) or id.",
      inputSchema: z.object({ item: ref }),
      execute: ({ item }) => call("GET", `items/${encodeURIComponent(item)}`),
    }),
    cos_list_queue: tool({
      description:
        "List the Founder Queue. state: founder_only (only the founder can decide), routed, booked or killed.",
      inputSchema: z.object({
        state: z
          .enum(["founder_only", "routed", "booked", "killed"])
          .optional(),
      }),
      execute: ({ state }) =>
        call("GET", `queue${state ? `?state=${state}` : ""}`),
    }),
    cos_log_note: tool({
      description:
        "Write a line to this agent's activity log in Company OS: a chase you sent, a weekly note, or anything the team should be able to trace.",
      inputSchema: z.object({
        type: z.enum(["chased", "weekly_note", "note", "drafted"]),
        summary: z.string().min(1).max(500),
        item_ref: ref.optional(),
        queue_item_id: z.uuid().optional(),
      }),
      execute: (args) =>
        call("POST", "events", { ...args, payload: { member: input.member } }),
    }),
  };
  if (can("add_to_queue"))
    tools.cos_add_to_queue = tool({
      description:
        "Put something new in the Founder Queue: a request, decision or problem that arrived through you. Routing rules may route it at once.",
      inputSchema: z.object({
        title: z.string().min(1).max(300),
        detail: z.string().max(5000).optional(),
        sender: z.string().max(200).optional(),
        domain_ref: ref.optional(),
        source: z.enum(["agent", "slack", "email", "meeting"]).optional(),
      }),
      execute: (args) =>
        call("POST", "queue", {
          source: "agent",
          sender: input.member.name,
          ...args,
        }),
    });
  if (can("route"))
    tools.cos_route = tool({
      description:
        "Route a Founder Queue item to the person who should own it, optionally creating the item in a workstream. Never route anything escalated to the founder.",
      inputSchema: z.object({
        queue_item_id: z.uuid(),
        owner_ref: ref,
        domain_ref: ref.optional(),
        workstream_ref: ref.optional(),
        create_item: z.boolean().optional(),
      }),
      execute: ({ queue_item_id, ...rest }) =>
        call("PATCH", `queue/${queue_item_id}`, { action: "route", ...rest }),
    });
  if (can("draft"))
    tools.cos_draft_reply = tool({
      description:
        "Save a drafted reply on a Founder Queue item for a person to review and send.",
      inputSchema: z.object({
        queue_item_id: z.uuid(),
        draft_reply: z.string().min(1).max(5000),
      }),
      execute: ({ queue_item_id, draft_reply }) =>
        call("PATCH", `queue/${queue_item_id}`, {
          action: "draft",
          draft_reply,
        }),
    });
  if (can("escalate"))
    tools.cos_escalate = tool({
      description:
        "Escalate to the founder when only they can decide: money, hiring, legal, a key client, or anything you are unsure about. Give the reason plainly.",
      inputSchema: z.object({
        reason: z.string().min(1).max(1000),
        queue_item_id: z.uuid().optional(),
        title: z.string().min(1).max(300).optional(),
        detail: z.string().max(5000).optional(),
      }),
      execute: (args) =>
        call("POST", "escalations", { sender: input.member.name, ...args }),
    });
  if (can("create_items"))
    tools.cos_create_item = tool({
      description: "Create an item in a Company OS workstream.",
      inputSchema: z.object({
        workstream: ref,
        title: z.string().min(1).max(300),
        assignee: z.string().max(100).optional(),
        due: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        priority: z
          .enum(["urgent", "high", "medium", "low", "none"])
          .optional(),
        status: z
          .enum(["intake", "owned", "in_motion", "blocked", "done"])
          .optional(),
        desc: z.string().max(5000).optional(),
      }),
      execute: (args) => call("POST", "items", args),
    });
  if (can("update_items"))
    tools.cos_update_item = tool({
      description:
        "Change a Company OS item (status, assignee, due date, priority, title) or add a comment, such as a chase or an update someone gave you.",
      inputSchema: z.object({
        item: ref,
        status: z
          .enum(["intake", "owned", "in_motion", "blocked", "done"])
          .optional(),
        assignee: z.string().max(100).optional(),
        due: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional(),
        priority: z
          .enum(["urgent", "high", "medium", "low", "none"])
          .optional(),
        title: z.string().min(1).max(300).optional(),
        comment: z.string().min(1).max(5000).optional(),
      }),
      execute: ({ item, comment, ...rest }) =>
        call("PATCH", `items/${encodeURIComponent(item)}`, {
          ...rest,
          ...(comment !== undefined && { comment: `${comment}\n— ${asked}` }),
        }),
    });
  if (can("import_meetings"))
    tools.cos_import_meeting = tool({
      description:
        "Import a meeting someone pasted or summarised: creates the Cadence event and one queue row per action. Mark founder: true on actions only the founder can take.",
      inputSchema: z.object({
        title: z.string().min(1).max(200),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        decisions: z.array(z.string().max(500)).max(100).optional(),
        blockers: z.array(z.string().max(500)).max(100).optional(),
        actions: z
          .array(
            z.object({
              title: z.string().min(1).max(300),
              owner: z.string().max(200).optional(),
              due: z
                .string()
                .regex(/^\d{4}-\d{2}-\d{2}$/)
                .optional(),
              founder: z.boolean().optional(),
              detail: z.string().max(5000).optional(),
            }),
          )
          .max(100)
          .optional(),
      }),
      execute: (args) => call("POST", "meetings/import", args),
    });
  return tools;
};

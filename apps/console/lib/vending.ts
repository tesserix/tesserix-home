import { z } from "zod";

export const tasks: { id: string; phase: string; title: string; detail: string; signature?: boolean }[] = [
  { id: "demand", phase: "Site review", title: "Confirm demand and menu", detail: "Record survey favourites, price limits, dietary needs, foot traffic and competing options." },
  { id: "margin", phase: "Site review", title: "Check break-even sales", detail: "Allow for stock, spoilage, payment fees, commission, electricity, travel and repairs. Set a pilot review date." },
  { id: "authority", phase: "Site review", title: "Verify who can approve placement", detail: "Confirm the property owner, tenant authority and any landlord or building approvals. Record the exact machine position." },
  { id: "docs", phase: "Agreements", title: "Prepare legal documents", detail: "Review the placement licence, machine ownership, liability, damage, theft, disputes, termination notice and removal costs with an adviser." },
  { id: "licence", phase: "Agreements", title: "Sign the placement agreement", detail: "Both parties agree on term, trial, rent or commission, sales reporting, settlement dates, utilities and restoration on exit.", signature: true },
  { id: "access", phase: "Agreements", title: "Sign the entry and exit agreement", detail: "Agree on authorised staff, refill and maintenance hours, notice, escorts, after-hours repairs, check-in, locking up, sign-out and key return.", signature: true },
  { id: "insurance", phase: "Agreements", title: "Verify insurance cover", detail: "Confirm public and product liability, equipment and worker cover. Record certificate reference and renewal date." },
  { id: "permits", phase: "Safety", title: "Check local food and trading rules", detail: "Confirm registration, permits, training and inspection requirements with the council for this site and product range." },
  { id: "food", phase: "Safety", title: "Approve stock and recall procedures", detail: "Check supplier traceability, batch logs, allergens, labels, expiry rotation, pest control and recall contacts." },
  { id: "cold", phase: "Safety", title: "Verify temperature controls", detail: "Document storage and transport limits, monitoring, alarms and stop-sale rules for faults or power loss. Note if shelf-stable only." },
  { id: "survey", phase: "Installation", title: "Inspect the delivery route and site", detail: "Measure doors, lifts and floor capacity. Check ventilation, accessible reach, fire exits, loading access, mobile signal and power." },
  { id: "install", phase: "Installation", title: "Install and secure the machine", detail: "Record serial number, warranty and condition. Verify electrical safety, levelling, tip protection and clearances with the installer." },
  { id: "payment", phase: "Installation", title: "Test purchases and refunds", detail: "Match prices to slots, test each vend, failed delivery, refund and settlement. Display support details and refund instructions." },
  { id: "handover", phase: "Launch", title: "Sign the site handover", detail: "Walk through access and emergency shutdown with the site representative. Record condition photos, opening stock and acceptance.", signature: true },
  { id: "service", phase: "Launch", title: "Schedule refills and cleaning", detail: "Assign a route owner and backup. Set the first visit, reorder levels, expiry checks, sanitising, waste removal and visit log." },
  { id: "repair", phase: "Launch", title: "Schedule maintenance and escalation", detail: "Record service intervals, response times, fault reporting, isolation procedure and the next inspection." },
  { id: "review", phase: "Launch", title: "Book the first performance review", detail: "Set a date to reconcile sales, payouts, stock losses and complaints. Review product mix and agree when to relocate or remove the machine." },
];

export const phases = [...new Set(tasks.map(task => task.phase))];
export const statuses = ["To do", "In progress", "Blocked", "Done"] as const;
const date = z.union([z.literal(""), z.iso.date()]);
const item = z.strictObject({
  owner: z.string().max(100), eta: date, status: z.enum(statuses),
  notes: z.string().max(600), signedBy: z.string().max(160), signedOn: date,
});
export type Item = z.infer<typeof item>;
export const emptyItem: Item = { owner: "", eta: "", status: "To do", notes: "", signedBy: "", signedOn: "" };

export const checklistSchema = z.strictObject({
  id: z.uuid(), revision: z.number().int().min(0).max(2147483646),
  customer: z.string().trim().min(1).max(100), site: z.string().trim().min(1).max(140),
  items: z.partialRecord(z.enum(tasks.map(task => task.id)), item),
}).superRefine(({ items }, context) => {
  for (const task of tasks) {
    const entry = items[task.id];
    if (entry?.status !== "Done") continue;
    if (!entry.owner.trim()) {
      context.addIssue({ code: "custom", message: task.title + " needs a responsible person." });
    }
    if (task.signature && (!entry.signedBy.trim() || !entry.signedOn || !entry.notes.trim())) {
      context.addIssue({ code: "custom", message: task.title + " needs signers, date and agreement reference." });
    }
  }
});
export type Checklist = z.infer<typeof checklistSchema>;

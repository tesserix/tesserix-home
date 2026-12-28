"use client";

import { useState } from "react";
import { CheckCircle2, Circle, Plus } from "lucide-react";
import { Button } from "@tesserix/web";
import { emptyItem, phases, statuses, tasks, type Checklist, type Item } from "@/lib/vending";
import { saveAction } from "./actions";

const field = "mt-1 block min-h-10 w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground";
const blank: Checklist = { id: "", revision: 0, customer: "", site: "", items: {} };

export function ChecklistEditor({ initial }: { initial: Checklist[] }) {
  const [rows, setRows] = useState(initial);
  const [draft, setDraft] = useState(initial[0] ?? blank);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const done = tasks.filter(task => draft.items[task.id]?.status === "Done").length;
  const blocked = tasks.filter(task => draft.items[task.id]?.status === "Blocked").length;

  function select(next: Checklist) {
    if (dirty && !window.confirm("Discard unsaved changes to this checklist?")) return;
    setDraft(next);
    setDirty(false);
    setError("");
  }

  function change(patch: Partial<Checklist>) {
    setDraft({ ...draft, ...patch });
    setDirty(true);
    setError("");
  }

  async function save() {
    setSaving(true);
    setError("");
    try {
      const input = draft.id ? draft : { ...draft, id: crypto.randomUUID() };
      setDraft(input);
      const result = await saveAction(input);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setRows([result.value, ...rows.filter(row => row.id !== result.value.id)]);
      setDraft(result.value);
      setDirty(false);
    } catch {
      setError("Save could not be confirmed. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={event => { event.preventDefault(); void save(); }} className="space-y-4 text-sm">
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-0 flex-1">Customer checklists
            <select className={field} value={draft.revision ? draft.id : ""}
              onChange={event => select(rows.find(row => row.id === event.target.value) ?? blank)}>
              <option value="">New checklist</option>
              {rows.map(row => <option key={row.id} value={row.id}>{row.customer} · {row.site}</option>)}
            </select>
          </label>
          <Button type="button" variant="outline" onClick={() => select(blank)}><Plus size={16} /> New site</Button>
        </div>
        <div className="grid gap-4 rounded-xl border bg-card p-5 sm:grid-cols-2">
          <label>Customer<input required maxLength={100} className={field} value={draft.customer}
            onChange={event => change({ customer: event.target.value })} /></label>
          <label>Site or machine location<input required maxLength={140} className={field} value={draft.site}
            onChange={event => change({ site: event.target.value })} /></label>
          <div className="sm:col-span-2">
            <div className="mb-2 flex justify-between font-medium">
              <span>{done} of {tasks.length} complete</span>
              {!!blocked && <span className="text-destructive">{blocked} blocked</span>}
            </div>
            <progress aria-label="Checklist progress" value={done} max={tasks.length} className="h-2 w-full accent-emerald-600" />
          </div>
        </div>
        <p className="text-muted-foreground">Record references to signed documents here. Keep originals secure. Never enter keys, access codes or card details.</p>
        {phases.map((phase, index) => {
          const group = tasks.filter(task => task.phase === phase);
          const count = group.filter(task => draft.items[task.id]?.status === "Done").length;
          return (
            <section key={phase} className="overflow-hidden rounded-xl border bg-card">
              <h2 className="flex justify-between bg-muted/60 px-4 py-3 font-semibold">
                <span>{index + 1}. {phase}</span><span>{count} / {group.length}</span>
              </h2>
              {group.map(task => {
                const item = draft.items[task.id] ?? emptyItem;
                function update(patch: Partial<Item>) {
                  change({ items: { ...draft.items, [task.id]: { ...item, ...patch } } });
                }
                return (
                  <details key={draft.id + task.id} className="border-t">
                    <summary className="cursor-pointer px-4 py-4 hover:bg-muted/30">
                      <span className="inline-flex items-center gap-2 align-middle font-medium">
                        {item.status === "Done" ? <CheckCircle2 size={16} className="text-emerald-600" /> : <Circle size={16} />}
                        {task.title}
                      </span>
                      <span className="mt-1 block break-words pl-10 text-xs text-muted-foreground">
                        {[item.status, item.owner, item.eta, task.signature && (item.signedOn && item.signedBy ? "Signed " + item.signedOn : "Signature required")].filter(Boolean).join(" · ")}
                      </span>
                    </summary>
                    <div className="grid gap-3 px-5 pb-5 sm:grid-cols-3">
                      <p className="text-muted-foreground sm:col-span-3">{task.detail}</p>
                      <label>Responsible person<input className={field} maxLength={100} value={item.owner} onChange={e => update({ owner: e.target.value })} /></label>
                      <label>ETA<input type="date" className={field} value={item.eta} onChange={e => update({ eta: e.target.value })} /></label>
                      <label>Status<select className={field} value={item.status} onChange={e => update({ status: e.target.value as Item["status"] })}>
                        {statuses.map(status => <option key={status}>{status}</option>)}
                      </select></label>
                      {task.signature && <>
                        <label className="sm:col-span-2">Signed by both parties<input className={field} maxLength={160} value={item.signedBy} onChange={e => update({ signedBy: e.target.value })} /></label>
                        <label>Date signed<input type="date" className={field} value={item.signedOn} onChange={e => update({ signedOn: e.target.value })} /></label>
                      </>}
                      <label className="sm:col-span-3">{task.signature ? "Agreement reference and notes" : "Notes and next steps"}
                        <textarea className={field} maxLength={600} value={item.notes} onChange={e => update({ notes: e.target.value })} />
                      </label>
                    </div>
                  </details>
                );
              })}
            </section>
          );
        })}
      </fieldset>
      <div className="sticky bottom-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-background p-3 shadow-lg">
        <span role="status" className={error ? "text-destructive" : "text-muted-foreground"}>
          {error || (saving ? "Saving…" : dirty ? "Unsaved changes" : draft.revision ? "Saved" : "Enter a customer and site")}
        </span>
        <Button type="submit" disabled={!dirty || saving}>Save checklist</Button>
      </div>
    </form>
  );
}

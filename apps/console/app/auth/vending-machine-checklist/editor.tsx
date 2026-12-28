"use client";

import { useState } from "react";
import { ChevronDown, Plus, Save } from "lucide-react";
import { Button, Combobox, Input } from "@tesserix/web";
import { emptyItem, phases, tasks, type Checklist } from "@/lib/vending";
import { saveAction } from "./actions";
import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import { Choice } from "./controls";
import { TaskRow } from "./task-row";

const blank: Checklist = { id: "", revision: 0, customer: "", site: "", items: {} };

export function ChecklistEditor({ initial }: { initial: Checklist[] }) {
  const [rows, setRows] = useState(initial);
  const [phase, setPhase] = useState(phases[0]);
  const [pending, setPending] = useState<Checklist | null>(null);
  const [draft, setDraft] = useState(initial[0] ?? blank);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const done = tasks.filter(task => draft.items[task.id]?.status === "Done").length;
  const blocked = tasks.filter(task => draft.items[task.id]?.status === "Blocked").length;

  function select(next: Checklist) {
    if (dirty) {
      setPending(next);
      return;
    }
    switchSite(next);
  }

  function switchSite(next: Checklist) {
    setPending(null);
    setPhase(phases[0]);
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

  const groups = phases.map(name => {
    const entries = tasks.filter(task => task.phase === name);
    return {
      name, entries,
      complete: entries.filter(task => draft.items[task.id]?.status === "Done").length,
      blocked: entries.some(task => draft.items[task.id]?.status === "Blocked"),
    };
  });
  const current = groups[phases.indexOf(phase)];
  const percent = Math.round(100 * done / tasks.length);
  return (
    <form onSubmit={event => { event.preventDefault(); void save(); }} className="space-y-5 pb-16 text-sm">
      <fieldset disabled={saving} className="min-w-0 space-y-5">
        <div className="flex flex-wrap items-end gap-3">
          <div className="relative min-w-0 flex-1 basis-48">
            <Combobox aria-label="Customer site" className="[&_input]:min-h-11 [&_input]:pr-9"
              options={rows.map(row => ({ value: row.id, label: row.customer + " · " + row.site }))}
              value={draft.revision ? draft.id : ""} placeholder="Find a customer site"
              searchPlaceholder="Search customer or site" emptyText="No matching sites"
              disabled={!rows.length || saving}
              onValueChange={id => {
                const row = rows.find(entry => entry.id === id);
                if (row && id !== draft.id) select(row);
              }} />
            <ChevronDown className="pointer-events-none absolute right-3 top-3.5 size-4 text-muted-foreground" />
          </div>
          <Button className="min-h-11" type="button" variant="outline" onClick={() => select(blank)}><Plus size={16} /> New site</Button>
        </div>
        <section className="rounded-2xl border bg-card p-5 shadow-sm">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="font-medium">Customer
              <Input required className="mt-1.5 min-h-11" placeholder="Business name" maxLength={100} value={draft.customer}
                onChange={event => change({ customer: event.target.value })} /></label>
            <label className="font-medium">Site or machine location
              <Input required className="mt-1.5 min-h-11" placeholder="Building, floor or machine ID" maxLength={140} value={draft.site}
                onChange={event => change({ site: event.target.value })} /></label>
          </div>
          <div className="mb-2 mt-5 flex flex-wrap items-baseline gap-2">
            <span className="text-xl font-semibold tabular-nums">{percent}%</span>
            <span className="text-muted-foreground">{done} of {tasks.length} complete</span>
            {!!blocked && <span className="ml-auto rounded-full bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-800 dark:text-amber-300">{blocked} blocked</span>}
          </div>
          <div role="progressbar" aria-label="Checklist progress" aria-valuenow={done} aria-valuemax={tasks.length}
            className="h-2 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-emerald-600 transition-all" style={{ width: percent + "%" }} />
          </div>
        </section>
        <div className="grid items-start gap-4 md:grid-cols-[14rem_minmax(0,1fr)]">
          <div className="md:hidden">
            <Choice label="Checklist section" options={phases} value={phase} onChange={setPhase} />
          </div>
          <nav aria-label="Checklist sections" className="hidden space-y-1 md:block">
            {groups.map(group =>
              <button type="button" key={group.name} aria-current={group.name === phase ? "step" : undefined}
                onClick={() => setPhase(group.name)}
                className="flex w-full items-center justify-between gap-1 rounded-lg px-3 py-3 text-left text-sm hover:bg-muted aria-[current=step]:bg-emerald-500/10 aria-[current=step]:font-semibold aria-[current=step]:text-emerald-700 dark:aria-[current=step]:text-emerald-300">
                {group.name}
                <span className="shrink-0 text-xs tabular-nums">{group.blocked && <span aria-label="Blocked" className="mr-1 text-amber-600">!</span>}{group.complete}/{group.entries.length}</span>
              </button>)}
          </nav>
          <section className="min-w-0 rounded-2xl border bg-card shadow-sm">
            <h2 className="flex items-center justify-between gap-2 p-4 text-base font-semibold">
              {current.name}<span className="text-xs font-medium text-muted-foreground">{current.complete} of {current.entries.length}</span>
            </h2>
            {current.entries.map(task => {
              const item = draft.items[task.id] ?? emptyItem;
              return <TaskRow key={draft.id + task.id} task={task} item={item}
                update={patch => change({ items: { ...draft.items, [task.id]: { ...item, ...patch } } })} />;
            })}
          </section>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">Use document references for signed agreements. Keep keys, access codes and card details out of notes.</p>
      </fieldset>
      <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-card p-3 shadow-lg">
        <span role="status" className={error ? "text-destructive" : "text-muted-foreground"}>
          {error || (saving ? "Saving…" : dirty ? "Unsaved changes" : draft.revision ? "Saved" : "Enter a customer and site")}
        </span>
        <Button type="submit" disabled={!dirty || saving}><Save size={16} /> Save checklist</Button>
      </div>
      <DestructiveConfirmDialog open={!!pending} onOpenChange={open => { if (!open) setPending(null); }}
        title="Discard unsaved changes?" description="Switching sites will discard edits across all checklist sections."
        confirmLabel="Discard changes" confirmId="discard-site" loading={false}
        onConfirm={() => { if (pending) switchSite(pending); }} />
    </form>
  );
}

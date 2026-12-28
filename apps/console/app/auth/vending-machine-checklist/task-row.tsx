"use client";

import { useId, useState } from "react";
import { CheckCircle2, ChevronDown, Circle, Clock3, OctagonAlert, X } from "lucide-react";
import { DatePicker, Input, Textarea } from "@tesserix/web";
import { statuses, type Item, type tasks } from "@/lib/vending";
import { Choice } from "./controls";

const appearance = {
  "To do": { icon: Circle, style: "bg-muted text-muted-foreground" },
  "In progress": { icon: Clock3, style: "bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  Blocked: { icon: OctagonAlert, style: "bg-amber-500/10 text-amber-800 dark:text-amber-300" },
  Done: { icon: CheckCircle2, style: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
};

function DateField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <div role="group" aria-label={label} className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="font-medium">{label}</span>
        {value && <button type="button" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          aria-label={"Clear " + label} onClick={() => onChange("")}><X size={14} /> Clear</button>}
      </div>
      <DatePicker value={value} placeholder={label === "ETA" ? "Select ETA" : "Select date signed"} onValueChange={onChange}
        className="[&_[role=dialog]]:max-w-[calc(100vw-5rem)] sm:[&_[role=dialog]]:right-0" />
    </div>
  );
}

export function TaskRow({ task, item, update }: {
  task: (typeof tasks)[number];
  item: Item;
  update: (patch: Partial<Item>) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { icon: Icon, style } = appearance[item.status];
  const signed = item.signedOn && item.signedBy.trim();
  return (
    <div className="border-t text-sm">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 px-4 py-4 text-left hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span className={`grid size-8 shrink-0 place-items-center rounded-full ${style}`}><Icon size={17} /></span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 basis-48">
            <span className="font-medium">{task.title}</span>
            <span className="block break-words text-xs leading-5 text-muted-foreground">
              {[item.owner, item.eta && "Due " + item.eta, task.signature && (signed ? "Signed " + item.signedOn : "Signature required")].filter(Boolean).join(" · ")}
            </span>
          </span>
          <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${style}`}>{item.status}</span>
        </span>
        <ChevronDown size={16} className={open ? "rotate-180" : "text-muted-foreground"} />
      </button>
      {open && <div id={id} className="grid gap-4 bg-muted/25 p-4 sm:grid-cols-2">
        <p className="leading-relaxed text-muted-foreground sm:col-span-2">{task.detail}</p>
        <label className="block font-medium">Responsible person
          <Input className="mt-1.5 min-h-11 bg-background" placeholder="Assign a name" maxLength={100} value={item.owner} onChange={e => update({ owner: e.target.value })} />
        </label>
        <DateField label="ETA" value={item.eta} onChange={eta => update({ eta })} />
        <div className="sm:col-span-2">
          <Choice label="Status" options={statuses} value={item.status} onChange={status => update({ status: status as Item["status"] })} />
        </div>
        {task.signature && <>
          <label className="font-medium">Signed by both parties
            <Input className="mt-1.5 min-h-11 bg-background" maxLength={160} value={item.signedBy} onChange={e => update({ signedBy: e.target.value })} />
          </label>
          <DateField label="Date signed" value={item.signedOn} onChange={signedOn => update({ signedOn })} />
        </>}
        <label className="font-medium sm:col-span-2">{task.signature ? "Agreement reference and notes" : "Notes and next steps"}
          <Textarea className="mt-1.5 min-h-24 bg-background" maxLength={600} value={item.notes} onChange={e => update({ notes: e.target.value })} />
        </label>
      </div>}
    </div>
  );
}

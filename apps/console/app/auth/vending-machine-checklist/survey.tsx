"use client";

import { useRef, useState } from "react";
import { Button, Checkbox, Input, Textarea } from "@tesserix/web";
import { products, type Survey } from "@/lib/vending-surveys";
import { submitSurvey } from "./actions";
import { Choice } from "./controls";

const field = "mt-1 block w-full rounded-lg border bg-background px-3 py-2";
const business = [
  ["traffic", "Venue type and estimated daily visitors"],
  ["hours", "Opening hours and busiest periods"],
  ["access", "Who approves entry for deliveries, refills and repairs?"],
  ["facilities", "Available space, power, mobile signal and loading access"],
  ["terms", "Preferred trial period, rent or commission"],
];

export function SurveyForm({ form }: { form: Survey["form"] }) {
  const key = useRef("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [choice, setChoice] = useState("");
  const [frequency, setFrequency] = useState("");
  return (
    <form className="space-y-4 rounded-xl border bg-card p-5 text-sm" onSubmit={async event => {
      event.preventDefault();
      const element = event.currentTarget;
      const data = new FormData(element);
      if (form === "vending-customers" && (!choice || !frequency)) {
        setMessage("Choose a product, first choice and purchase frequency.");
        return;
      }
      key.current ||= crypto.randomUUID();
      setSaving(true);
      try {
        const result = await submitSurvey({
          ...Object.fromEntries(data), id: key.current, form,
          ...(form === "vending-customers" ? { products: selected, choice, frequency } : {}),
        });
        setMessage(result.message);
        if (result.ok) {
          element.reset();
          setSelected([]);
          setChoice("");
          setFrequency("");
          key.current = "";
        }
      } catch {
        setMessage("Could not confirm the save. Please retry.");
      } finally {
        setSaving(false);
      }
    }}>
      <fieldset className="space-y-4" disabled={saving}>
        <p className="text-muted-foreground">Ask permission before recording responses. Leave out personal details, health information and access codes.</p>
        <label className="block">Customer site<Input className={field} name="site" required maxLength={140} /></label>
        {form === "vending-customers" ? <>
          <fieldset>
            <legend className="mb-2 font-medium">What would you buy here? Choose up to five.</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {products.map(product => {
                const checked = selected.includes(product);
                return (
                  <label key={product} className={`flex min-h-12 cursor-pointer items-center gap-2 rounded-xl border p-3 transition-colors ${checked ? "border-emerald-600 bg-emerald-500/10" : "hover:bg-muted"}`}>
                    <Checkbox aria-label={product} checked={checked} disabled={saving || (!checked && selected.length >= 5 && product !== "None")}
                      onCheckedChange={value => {
                        const next = !value ? selected.filter(item => item !== product) :
                          product === "None" ? ["None"] : [...selected.filter(item => item !== "None"), product];
                        setSelected(next);
                        if (!next.includes(choice)) setChoice("");
                        if (product === "None" || selected.includes("None")) {
                          setChoice(next.includes("None") ? "None" : "");
                          setFrequency(next.includes("None") ? "Never" : "");
                        }
                      }} />
                    {product}
                  </label>
                );
              })}
            </div>
          </fieldset>
          {choice === "None" ? <input type="hidden" name="price" value="Not applicable" /> : <>
            <Choice label="First choice" value={choice} options={selected} onChange={setChoice}
              disabled={!selected.length || saving} placeholder={selected.length ? "Choose a favourite" : "Select products above"} />
            <label className="block">Maximum price for your first choice, including currency<Input className={field} name="price" required maxLength={180} /></label>
            <Choice label="How often would you buy it?" value={frequency} disabled={saving} onChange={setFrequency}
              placeholder="Select frequency" options={["Daily", "A few times a week", "Weekly", "Monthly", "Rarely", "Never"]} />
          </>}
        </> : business.map(([name, label]) => <label key={name} className="block">{label}<Input name={name} required maxLength={180} className={field} /></label>)}
        <label className="block">Other preferences or follow-up notes<Textarea className={field} maxLength={600} name="notes" /></label>
        <Button type="submit">{saving ? "Saving…" : "Record response"}</Button>
      </fieldset>
      <p role="status">{message}</p>
    </form>
  );
}

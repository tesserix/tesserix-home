"use client";

import { useRef, useState } from "react";
import { Button } from "@tesserix/web";
import { products, type Survey } from "@/lib/vending-surveys";
import { submitSurvey } from "./actions";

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
  return (
    <form className="space-y-4 rounded-xl border bg-card p-5 text-sm" onSubmit={async event => {
      event.preventDefault();
      const element = event.currentTarget;
      const data = new FormData(element);
      key.current ||= crypto.randomUUID();
      setSaving(true);
      try {
        const result = await submitSurvey({
          ...Object.fromEntries(data), id: key.current, form,
          ...(form === "vending-customers" ? { products: data.getAll("products") } : {}),
        });
        setMessage(result.message);
        if (result.ok) {
          element.reset();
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
        <label className="block">Customer site<input className={field} name="site" required maxLength={140} /></label>
        {form === "vending-customers" ? <>
          <fieldset>
            <legend className="mb-2 font-medium">What would you buy here? Choose up to five.</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {products.map(product => <label key={product} className="flex items-center gap-2 rounded-md border p-2">
                <input type="checkbox" value={product} name="products" />{product}
              </label>)}
            </div>
          </fieldset>
          <label className="block">First choice<select className={field} name="choice" required defaultValue="">
            <option value="">Select a product</option>{products.map(p => <option key={p}>{p}</option>)}
          </select></label>
          <label className="block">Maximum price for your first choice, including currency<input className={field} name="price" required maxLength={180} /></label>
          <label className="block">How often would you buy it?<select name="frequency" required className={field} defaultValue="">
            <option value="">Select frequency</option>{["Daily", "A few times a week", "Weekly", "Monthly", "Rarely", "Never"].map(f => <option key={f}>{f}</option>)}
          </select></label>
        </> : business.map(([name, label]) => <label key={name} className="block">{label}<input name={name} required maxLength={180} className={field} /></label>)}
        <label className="block">Other preferences or follow-up notes<textarea className={field} maxLength={600} name="notes" /></label>
        <Button type="submit">{saving ? "Saving…" : "Record response"}</Button>
      </fieldset>
      <p role="status">{message}</p>
    </form>
  );
}

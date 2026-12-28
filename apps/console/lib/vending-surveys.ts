import { z } from "zod";

export const apps = {
  "vending-customers": { title: "Customer preferences", description: "Record food and drink choices, price and buying frequency." },
  "vending-business": { title: "Business questionnaire", description: "Assess demand, property access and commercial terms." },
  "vending-machine-checklist": { title: "Vending machine checklist", description: "Manage distributors, storage, preorders, site access and installation." },
  "vending-profit": { title: "Profit & loss", description: "Compare delivery costs, daily profit and payback as you add machines." },
  "vending-revenue": { title: "Company revenue", description: "Track monthly sales, costs and profit across all sites. Compare locations and see your annual trend." },
};

export const products = ["Water", "Sparkling water", "Sports drinks", "Protein shakes", "Juice",
  "Low-sugar drinks", "Tea or coffee", "Energy drinks", "Protein bars", "Nuts and seeds",
  "Fruit", "Yoghurt", "Sandwiches or wraps", "Savoury snacks", "Chocolate", "Confectionery",
  "Other", "None"] as const;

const shared = {
  id: z.uuid(), site: z.string().trim().min(1).max(140), notes: z.string().trim().max(600),
};
const answer = z.string().trim().min(1).max(180);
export const surveySchema = z.discriminatedUnion("form", [
  z.strictObject({
    ...shared, form: z.literal("vending-customers"), products: z.array(z.enum(products)).min(1).max(5),
    choice: z.enum(products), price: answer, frequency: answer,
  }),
  z.strictObject({
    ...shared, form: z.literal("vending-business"), traffic: answer, hours: answer,
    access: answer, facilities: answer, terms: answer,
  }),
]).refine(data => data.form === "vending-business" ||
  (data.products.includes(data.choice) && new Set(data.products).size === data.products.length &&
    (!data.products.includes("None") || data.products.length === 1)),
  "Select your first choice from the products ticked. Choose None on its own.");
export type Survey = z.infer<typeof surveySchema>;

export const modes = {
  self: "Self-delivery",
  hired: "Hire delivery",
  managed: "Fully managed",
};

export type Mode = keyof typeof modes;
export const example = {
  traffic: 300, conversion: 5, price: 4.5, days: 30, stock: 2,
  commission: 10, processing: 2, waste: 3, rent: 90, utilities: 40, service: 45,
  overhead: 80, visits: 4, fuel: 12, hours: 1.5, hourly: 30, hire: 55, management: 18,
  mode: "self" as Mode, tax: 25, capital: 5000, known: false, revenue: 2025, other: 0,
  goal: 12,
  wholesale: false, carton: 0, units: 24, freight: 0,
  area: 0, rate: 0, warehouseBills: 0, staff: 0, upi: 0, upiFee: 0,
  extras: [] as { label: string; amount: number; perSite: boolean; daily?: boolean }[],
};
export type Plan = typeof example;

export const indiaExample: Plan = {
  ...example, traffic: 600, conversion: 6, days: 30, price: 50, revenue: 54000,
  stock: 30, wholesale: true, carton: 696, freight: 24, units: 24,
  rent: 2500, utilities: 1200, service: 750, overhead: 1000,
  area: 100, rate: 20, warehouseBills: 500, staff: 0,
  visits: 8, fuel: 120, hire: 350, hourly: 200, upi: 85,
  capital: 150000, tax: 20,
};

export const regions = [
  "India · unassigned", "Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh",
  "Assam", "Bihar", "Chandigarh", "Chhattisgarh", "Dadra and Nagar Haveli and Daman and Diu",
  "Delhi", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jammu and Kashmir",
  "Jharkhand", "Karnataka", "Kerala", "Ladakh", "Lakshadweep", "Madhya Pradesh",
  "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha",
  "Puducherry", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana",
  "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
];

// One sale is one average basket. All sites start together and share the same monthly drivers.
export function project(plan: Plan, machines: number, months: number) {
  const p = plan;
  const scale = machines * months;
  const volume = p.known ? p.revenue / p.price : p.traffic * p.conversion / 100 * p.days;
  const sales = volume * p.price * scale;
  const income = sales + p.other * months;
  const unitCost = p.wholesale ? (p.carton + p.freight) / p.units : p.stock;
  const goods = volume * unitCost * scale;
  const warehouse = p.area * p.rate + p.warehouseBills + p.staff;
  const fee = (p.upi * p.upiFee + (100 - p.upi) * p.processing) / 100;
  const delivery = p.mode === "managed" ? 0 : p.visits * scale * (p.mode === "self" ? p.fuel : p.hire);
  const management = p.mode === "managed" ? p.management : 0;
  const fixed = [
    { label: "Site rent", value: p.rent * scale },
    { label: "Power & data", value: p.utilities * scale },
    { label: "Maintenance", value: p.service * scale },
    { label: "Shared overhead", value: p.overhead * months },
    { label: "Warehouse rent", value: p.area * p.rate * months },
    { label: "Warehouse bills", value: p.warehouseBills * months },
    { label: "Warehouse staff", value: p.staff * months },
    { label: p.mode === "self" ? "Fuel & tolls" : "Hired delivery", value: delivery },
    ...p.extras.map(e => ({ label: e.label.trim() || "Other expense",
      value: e.amount * (e.perSite ? scale : months) * (e.daily ? p.days : 1) })),
  ];
  const costs = [
    ...fixed,
    { label: "Stock", value: goods },
    { label: "Spoilage", value: goods * p.waste / 100 },
    { label: "Site commission", value: sales * p.commission / 100 },
    { label: "Payment fees", value: sales * fee / 100 },
    { label: "Management", value: sales * management / 100 },
  ].filter(c => c.value > 0).sort((a, b) => b.value - a.value);
  const expenses = costs.reduce((total, c) => total + c.value, 0);
  const beforeTax = income - expenses;
  const tax = Math.max(0, beforeTax) * p.tax / 100;
  const net = beforeTax - tax;
  const capital = p.capital * machines;
  const ownerTime = p.mode === "self" ? p.hours * p.visits * scale * p.hourly : 0;
  const contribution = p.price * (1 - (p.commission + fee + management) / 100) - unitCost * (1 + p.waste / 100);
  const fixedGap = fixed.reduce((sum, c) => sum + c.value, 0) - months * p.other;
  const days = months * p.days;
  const payback = capital === 0 ? 0 : net > 0 ? capital / (net / months) : null;
  // Gross up only the profit needed to fund the upfront cash purchase.
  const requiredProfit = capital === 0 ? 0 : capital / p.goal / (1 - p.tax / 100);
  const targetPerDay = contribution > 0 && Number.isFinite(requiredProfit)
    ? Math.max(0, Math.ceil((fixedGap / months + requiredProfit) / (contribution * p.days * machines) - 1e-9))
    : null;
  return {
    daily: {
      income: income / days, expenses: expenses / days, net: net / days, tax: tax / days,
      firstDayCash: net / days - capital, salesPerMachine: volume / p.days,
    },
    unitCost, warehouse, fee, contribution,
    targetPerDay, paybackDays: payback === null ? null : Math.ceil(payback * p.days),
    sales, income, expenses, costs, beforeTax, tax, net, ownerTime, capital, cash: net - capital,
    orders: volume * scale, margin: income > 0 ? net / income * 100 : null,
    payback,
    breakEven: contribution > 0 ? Math.ceil(Math.max(0, fixedGap) / contribution - 1e-9) : null,
  };
}

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const mobile = createRequire(new URL("../apps/mobile/package.json", import.meta.url));
const svg = createRequire(mobile.resolve("react-native-svg/package.json"));
const { selectAll, is } = svg("css-select");
const child = { type: "tag", name: "path", attribs: { class: "accent" }, children: [] };
const parent = { type: "tag", name: "svg", attribs: {}, children: [child] };
child.parent = parent;
assert.deepEqual(selectAll("svg > path.accent", parent), [child]);
assert.equal(is(child, "path.other"), false);

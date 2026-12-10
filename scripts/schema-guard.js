#!/usr/bin/env node
/**
 * Reads the SQL of `prisma migrate diff --script` on stdin and exits 1 when it
 * contains anything that can lose or reject existing data:
 *   DROP TABLE / COLUMN / TYPE, column type changes, enum renames,
 *   SET NOT NULL, and unique indexes on tables that already exist.
 * A unique index on a table created in the same diff is safe (the table is empty).
 */
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const sql = Buffer.concat(chunks).toString("utf8");
  const statements = sql
    .split(";")
    .map((s) => s.replace(/--[^\n]*\n/g, "").trim())
    .filter(Boolean);
  const created = new Set();
  for (const s of statements) {
    const m = s.match(/^CREATE TABLE "([^"]+)"/i);
    if (m) created.add(m[1]);
  }
  const bad = [];
  for (const s of statements) {
    const one = s.replace(/\s+/g, " ");
    if (/\bDROP (TABLE|COLUMN|TYPE)\b/i.test(one)) bad.push(one);
    else if (/ALTER COLUMN [^;]*(SET DATA TYPE| TYPE )/i.test(one)) bad.push(one);
    else if (/ALTER TYPE [^;]*RENAME/i.test(one)) bad.push(one);
    else if (/SET NOT NULL/i.test(one)) bad.push(one);
    else {
      const u = one.match(/CREATE UNIQUE INDEX [^ ]+ ON "([^"]+)"/i);
      if (u && !created.has(u[1])) bad.push(one);
    }
  }
  const changes = statements.filter((s) => /^(ALTER|CREATE|DROP)/i.test(s)).length;
  if (bad.length) {
    console.log(bad.slice(0, 20).join("\n"));
    process.exit(1);
  }
  console.log(`${changes} additive change(s)`);
  process.exit(0);
});

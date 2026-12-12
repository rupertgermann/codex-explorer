import { NextRequest, NextResponse } from "next/server";
import { inspectDatabase, jsonRows, openReadonly, quoteIdentifier, resolveDatabase } from "@/lib/database";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: NextRequest) {
  try {
    const id = request.nextUrl.searchParams.get("database") ?? "";
    const tableName = request.nextUrl.searchParams.get("table") ?? "";
    const search = request.nextUrl.searchParams.get("search")?.trim() ?? "";
    const page = Math.max(1, Math.floor(Number(request.nextUrl.searchParams.get("page")) || 1));
    const pageSize = Math.min(100, Math.max(10, Math.floor(Number(request.nextUrl.searchParams.get("pageSize")) || 50)));
    const direction = request.nextUrl.searchParams.get("direction") === "asc" ? "ASC" : "DESC";

    const path = resolveDatabase(id);
    const database = inspectDatabase(path);
    const table = database.tables.find((candidate) => candidate.name === tableName);
    if (!table) throw new Error("Unknown table.");
    const requestedSort = request.nextUrl.searchParams.get("sort");
    const primaryKey = table.columns.find((column) => column.pk)?.name;
    const sort = table.columns.find((column) => column.name === requestedSort)?.name ?? primaryKey ?? table.columns[0]?.name;
    if (!sort) throw new Error("This table has no readable columns.");

    const searchable = table.columns.filter((column) => !/BLOB/i.test(column.type));
    const where = search
      ? `WHERE ${searchable.map((column) => `CAST(${quoteIdentifier(column.name)} AS TEXT) LIKE ? ESCAPE '!'`).join(" OR ") || "0"}`
      : "";
    const pattern = `%${search.replace(/[!%_]/g, "!$&")}%`;
    const parameters = search ? searchable.map(() => pattern) : [];
    const sql = `SELECT * FROM ${quoteIdentifier(table.name)} ${where} ORDER BY ${quoteIdentifier(sort)} ${direction} LIMIT ? OFFSET ?`;

    const db = openReadonly(path);
    try {
      const statement = db.prepare(sql);
      statement.setReadBigInts(true);
      const records = statement.all(...parameters, pageSize + 1, (page - 1) * pageSize);
      const hasMore = records.length > pageSize;
      const rows = jsonRows(records.slice(0, pageSize));
      let total = database.rowCountsEstimated ? null : table.rowEstimate;
      if (search && !database.rowCountsEstimated) {
        const count = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table.name)} ${where}`).get(...parameters) as { count: number | bigint };
        total = Number(count.count);
      }
      return NextResponse.json({ rows, columns: table.columns, total, hasMore, page, pageSize, sort, direction: direction.toLowerCase() });
    } finally {
      db.close();
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not read table." }, { status: 400 });
  }
}

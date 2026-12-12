#!/usr/bin/env python3
"""Stream-add a Source column to an MPS PO List workbook.

Reads a PO->source JSON map and writes every sheet with an extra Source column.
Uses openpyxl read_only + write_only to stay memory-efficient on ~2M-row files.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import Counter
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Font


def extract_unique_pos(input_path: str) -> list[str]:
    wb = load_workbook(input_path, read_only=True, data_only=True)
    pos: set[str] = set()
    for sheet_name in wb.sheetnames:
        ws = wb[sheet_name]
        rows = ws.iter_rows(values_only=True)
        header = next(rows, None)
        if header is None:
            continue
        po_idx = 1
        for i, h in enumerate(header):
            if h is None:
                continue
            if str(h).strip().lower() in {"po number", "po_number", "po"}:
                po_idx = i
                break
        for row in rows:
            if not row or po_idx >= len(row) or row[po_idx] is None:
                continue
            po = str(row[po_idx]).strip()
            if po:
                pos.add(po)
    wb.close()
    return sorted(pos)


def enrich(input_path: str, map_path: str, output_path: str, default_source: str = "") -> None:
    t0 = time.time()
    with open(map_path, encoding="utf-8") as f:
        source_map: dict[str, str] = json.load(f)

    in_wb = load_workbook(input_path, read_only=True, data_only=True)
    out_wb = Workbook(write_only=True)
    header_font = Font(bold=True)

    grand: Counter[str] = Counter()
    missing_po: Counter[str] = Counter()
    total_rows = 0

    for sheet_name in in_wb.sheetnames:
        in_ws = in_wb[sheet_name]
        out_ws = out_wb.create_sheet(title=sheet_name)
        rows = in_ws.iter_rows(values_only=True)
        header = next(rows, None)
        if header is None:
            continue

        header_vals = [*(header or ()), "Source"]
        header_cells = []
        for v in header_vals:
            cell = WriteOnlyCell(out_ws, value=v)
            cell.font = header_font
            header_cells.append(cell)
        out_ws.append(header_cells)

        po_idx = 1
        for i, h in enumerate(header or ()):
            if h is None:
                continue
            if str(h).strip().lower() in {"po number", "po_number", "po"}:
                po_idx = i
                break

        sheet_count = 0
        sheet_dist: Counter[str] = Counter()
        for row in rows:
            if row is None:
                continue
            vals = list(row)
            po_raw = vals[po_idx] if po_idx < len(vals) else None
            po = "" if po_raw is None else str(po_raw).strip()
            if po and po in source_map:
                src = source_map[po]
            elif po:
                src = default_source
                missing_po[po] += 1
            else:
                src = default_source
            vals.append(src)
            out_ws.append(vals)
            sheet_count += 1
            total_rows += 1
            if src:
                sheet_dist[src] += 1
                grand[src] += 1
            if sheet_count % 200_000 == 0:
                print(f"  {sheet_name}: {sheet_count:,} rows...", flush=True)

        print(f"{sheet_name}: {sheet_count:,} rows | dist={dict(sheet_dist)}", flush=True)

    in_wb.close()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out_wb.save(out)
    print(
        f"done rows={total_rows:,} dist={dict(grand)} "
        f"missing_po_keys={len(missing_po)} elapsed={time.time() - t0:.1f}s out={out}",
        flush=True,
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_pos = sub.add_parser("unique-pos", help="Print unique PO numbers as JSON")
    p_pos.add_argument("--input", required=True)
    p_pos.add_argument("--output", required=True)

    p_en = sub.add_parser("enrich", help="Write workbook with Source column")
    p_en.add_argument("--input", required=True)
    p_en.add_argument("--map", required=True)
    p_en.add_argument("--output", required=True)
    p_en.add_argument("--default-source", default="")

    args = ap.parse_args()
    if args.cmd == "unique-pos":
        pos = extract_unique_pos(args.input)
        Path(args.output).write_text(json.dumps(pos), encoding="utf-8")
        print(f"unique_pos={len(pos):,} -> {args.output}", flush=True)
        return 0

    enrich(args.input, args.map, args.output, args.default_source)
    return 0


if __name__ == "__main__":
    sys.exit(main())

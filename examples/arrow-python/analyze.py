"""Read an Apache Arrow IPC stream written by `table.toArrow()` into PyArrow, Polars, and pandas.

Install optional Python dependencies:
    pip install pyarrow polars pandas
"""

from __future__ import annotations

import pathlib
import sys

import pyarrow.ipc as pa_ipc


def load_arrow_stream(path: pathlib.Path) -> None:
    raw = path.read_bytes()

    # 1. PyArrow zero-copy IPC stream reader
    with pa_ipc.open_stream(raw) as reader:
        pa_table = reader.read_all()

    print("PyArrow schema:")
    print(pa_table.schema)
    print(f"Rows: {pa_table.num_rows}")

    # 2. Convert directly to pandas DataFrame
    try:
        import pandas as _pd  # noqa: F401

        pdf = pa_table.to_pandas()
        print("\npandas head:")
        print(pdf.head())
    except ImportError:
        print("\n(pandas not installed; skip .to_pandas())")

    # 3. Or read directly into Polars DataFrame
    try:
        import polars as pl

        df = pl.read_ipc_stream(raw)
        print("\nPolars DataFrame:")
        print(df)
    except ImportError:
        print("\n(polars not installed; skip pl.read_ipc_stream())")


if __name__ == "__main__":
    target = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "metrics.arrow")
    load_arrow_stream(target)

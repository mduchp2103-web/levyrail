"""Lets `pytest templates/langchain` run from the repository root: the template imports the
`levyrail` package of sdks/python, which is not installed."""

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "sdks" / "python" / "src")]

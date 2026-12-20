"""Baselines to measure ReReAct against.

Without these the harness has no claim. Each baseline runs the same domain
pack and the same providers, so the only thing that differs is the control
flow.
"""

from .flat import FixedDepthBaseline, FlatBaseline

__all__ = ["FixedDepthBaseline", "FlatBaseline"]

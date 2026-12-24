"""Anti-cheat observability.

Two signals, both internal:

- ``battleworld_anticheat_flags_total{reason}`` -- one increment per reason a run was
  flagged or rejected for. The label is a stable reason code from
  :mod:`app.services.anti_cheat`, never a free-form string, so the label set stays
  bounded and dashboards keep working.
- ``battleworld_match_verifications_total{status}`` -- one increment per verdict, so the
  flag rate can be read against the total.

``/metrics`` is denied at the Nginx edge, so these are scraped inside the network only.
"""

from __future__ import annotations

from collections.abc import Iterable

from prometheus_client import Counter

ANTICHEAT_FLAGS = Counter(
    "battleworld_anticheat_flags_total",
    "Match submissions flagged or rejected, labelled by reason code.",
    labelnames=("reason",),
)

MATCH_VERIFICATIONS = Counter(
    "battleworld_match_verifications_total",
    "Match submissions verified, labelled by outcome.",
    labelnames=("status",),
)


def record_verification(status: str, reasons: Iterable[str]) -> None:
    """Record one verdict and each of its reasons."""
    MATCH_VERIFICATIONS.labels(status).inc()
    for reason in reasons:
        ANTICHEAT_FLAGS.labels(reason).inc()

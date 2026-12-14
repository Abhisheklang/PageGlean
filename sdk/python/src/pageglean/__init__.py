"""Python client for a PageGlean server. Standard library only."""

from .client import SCRAPE_PRESETS, PageGlean, PageGleanError, summarize_usage

__all__ = ["PageGlean", "PageGleanError", "SCRAPE_PRESETS", "summarize_usage"]
__version__ = "0.1.0"

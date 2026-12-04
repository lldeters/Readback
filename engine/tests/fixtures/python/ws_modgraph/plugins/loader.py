"""Dynamic imports: a constant name is inferred, a computed one unresolved; a module that the
package lacks is not found."""

import importlib

try:
    import plugins.legacy
except ImportError:
    legacy = None

CSV = importlib.import_module(".csv_export", __package__)


def load(name):
    return importlib.import_module(f"plugins.{name}")

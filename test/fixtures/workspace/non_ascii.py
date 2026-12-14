"""A call site after non-ASCII text on its line (P1-102): columns count UTF-16 code units."""


def dispatch(handlers, key):
    größe = "Größe 😀"; return handlers[key](größe)

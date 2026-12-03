"""Layout: tabs, form feeds and line continuations (ADR 013)."""


class Tabbed:
	def method(self):
		return 1

	def other(self):
		def nested():
			pass

		return nested


def after_form_feed():
    return 1


class Paged:
    def first(self):
        pass

        def second(self):
        pass


class Carried:
    x = 1
\
    def after_backslash_line(self):
        pass


def \
    continued_name():
    return 1


async \
 def continued_async():
    return 1


class \
ContinuedClass(
    object,
):
    pass


def head_over_lines(
    first,
    second=1,
) -> \
    int:
    return first


def blank_lines_with_spaces():
    x = 1
        
    
    return x


def trailing_comment():
    return 1  # the comment ends no statement


class Deep:
    class Deeper:
        class Deepest:
            def bottom(self):
                pass
    def after_deep(self):
        pass

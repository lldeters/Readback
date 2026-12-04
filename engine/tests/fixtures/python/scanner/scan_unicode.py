"""Unicode identifiers, as written and NFKC-normalized (ADR 013)."""


def größe(wert):
    return wert


class Ärger:
    def über(self):
        return "über"  # 'größe' 😀


def ﬁle():  # the ligature fi: NFKC makes the name 'file'
    return 1


def 𝐟𝐨𝐨():  # mathematical bold letters: NFKC makes the name 'foo'
    return 2


def ﬁx():  # 'fix' after NFKC: shadowed by the next definition
    return 3


def fix():
    return 4


class 日本:
    def 名前(self):
        return "😀"


@ﬁle
def after_emoji(): return "😀😀"  # columns after astral characters


def 𝔘𝔫𝔦():
    class Ünïcödé:
        def método(self):
            return "ñ"

    return Ünïcödé

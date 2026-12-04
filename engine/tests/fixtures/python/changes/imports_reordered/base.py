import os
import sys
from json import dumps, loads


def run():
    return os.getcwd(), sys.argv, dumps, loads

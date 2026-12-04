import sys
import os
from json import loads, dumps


def run():
    return os.getcwd(), sys.argv, dumps, loads

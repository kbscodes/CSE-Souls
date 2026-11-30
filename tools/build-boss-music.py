#!/usr/bin/env python3
"""Superseded: the boss music is now an original piece synthesized by tools/build-boss-theme.py.

This file used to cut the boss stems from a third-party track. Nothing of that track remains in the game. It is kept
only so old notes that mention it still lead somewhere: running it runs the new builder with the same arguments.
"""
import os
import runpy
import sys

if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    sys.argv[0] = os.path.join(here, 'build-boss-theme.py')
    runpy.run_path(sys.argv[0], run_name='__main__')

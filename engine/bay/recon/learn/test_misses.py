"""Checks of misses.py; no torch, no photographs."""
import numpy as np

import misses as M
import place as Q
import things as T


def box(what, y0, x0, y1, x1):
    return T.blank(what, (y0, x0, y1, x1), 0)


def test_a_strip_of_frame_is_not_a_window():
    t = np.array([box('window', 0, 0, 20, 1), box('window', 0, 0, 20, 4), box('sign', 0, 0, 2, 9), box('sign', 0, 0, 3, 9), box('opening', 0, 0, 30, 5), box('door', 0, 0, 20, 8)], T.ROW)
    assert M.real(t).tolist() == [False, True, False, True, False, True]


def test_scraps_are_neither_lost_nor_false():
    truth = np.array([box('window', 60, 10, 80, 30), box('window', 60, 31, 80, 32), box('door', 60, 40, 80, 50), box('window', 5, 10, 25, 30)], T.ROW)
    own = np.array([box('window', 60, 10, 80, 30), box('window', 60, 31, 80, 32), box('sign', 60, 60, 66, 70), box('door', 60, 40, 80, 50)], T.ROW)
    sure, known = np.array([-.1, -.2, -.3, -5.]), np.ones((90, 90), bool)
    got = M.tally((own, sure, truth, known), -2, 42)
    assert got['window'].tolist() == [1, 1, 1, 0]       # the strip and the upper window are not counted, nor the part on the strip
    assert got['sign'].tolist() == [0, 0, 0, 1]
    assert got['door'].tolist() == [1, 1, 0, 0]         # there among the proposals, but not sure enough
    known[50:] = False
    assert M.tally((own, sure, truth, known), -2, 42)['sign'][3] == 0       # nobody knows what is there
    assert Q.NONE == -1


if __name__ == '__main__':
    for k, f in list(globals().items()):
        if k.startswith('test_'):
            f()
            print('ok', k)

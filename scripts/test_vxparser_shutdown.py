import unittest

from vxparser_shutdown import stop_processes


class FakeProcess:
    def __init__(self, stays_alive_after_terminate=False):
        self.alive = True
        self.stays_alive_after_terminate = stays_alive_after_terminate
        self.terminated = 0
        self.killed = 0
        self.join_timeouts = []

    def is_alive(self):
        return self.alive

    def terminate(self):
        self.terminated += 1
        if not self.stays_alive_after_terminate:
            self.alive = False

    def kill(self):
        self.killed += 1
        self.alive = False

    def join(self, timeout=None):
        self.join_timeouts.append(timeout)


class StopProcessesTests(unittest.TestCase):
    def test_terminates_started_process(self):
        process = FakeProcess()

        errors = stop_processes([process])

        self.assertEqual(errors, [])
        self.assertEqual(process.terminated, 1)
        self.assertEqual(process.killed, 0)
        self.assertEqual(process.join_timeouts, [5])

    def test_kills_process_that_does_not_stop(self):
        process = FakeProcess(stays_alive_after_terminate=True)

        errors = stop_processes([process])

        self.assertEqual(errors, [])
        self.assertEqual(process.terminated, 1)
        self.assertEqual(process.killed, 1)
        self.assertEqual(process.join_timeouts, [5, 2])
        self.assertFalse(process.is_alive())

    def test_skips_none_and_deduplicates_processes(self):
        process = FakeProcess()

        errors = stop_processes([None, process, process])

        self.assertEqual(errors, [])
        self.assertEqual(process.terminated, 1)


if __name__ == "__main__":
    unittest.main()

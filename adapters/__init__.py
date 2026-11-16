"""Adapters connect the factory to outside systems through small interfaces.

IntakeAdapter (adapters/intake.py): where tickets come from.
Notifier (adapters/notify.py): where people are told about runs that need them.
Add a new source (Jira, Linear) or channel as one new file that implements the interface.
"""

"""Constants for the Ecovacs Open Platform integration."""

from os import environ

DOMAIN = "household_ecovacs"
CONF_ACCESS_KEY = "access_key"
CONF_NICKNAME = "nickname"
CONF_MODEL = "model"
CONF_ROBOT = "robot"

# Keep the Colima bridge as the default for the existing trial.
HOUSEHOLD_PROXY = environ.get("HOUSEHOLD_ECOVACS_PROXY", "http://172.17.0.1:17892") or None

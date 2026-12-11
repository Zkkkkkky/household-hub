"""Settings for the Philips Water Health integration."""

from os import environ

DOMAIN = "household_philips_water"
CONF_ACCESS_TOKEN = "access_token"
CONF_CODE = "code"
CONF_DEVICE_ID = "device_id"
CONF_MODEL = "model"
CONF_NAME = "name"
CONF_PHONE = "phone"
CONF_PRODUCT_TYPE = "product_type"

HOUSEHOLD_PROXY = environ.get(
    "HOUSEHOLD_PHILIPS_WATER_PROXY", environ.get("HOUSEHOLD_XIAOMI_PROXY")
) or None

"""ONVIF entity validation and initial profile selection by the HA owner."""

import re


def valid_camera_id(entity_id):
    return isinstance(entity_id, str) and re.fullmatch(r"camera\.[a-z0-9_]{1,248}", entity_id) is not None


def validate_profiles(profiles):
    if not isinstance(profiles, dict):
        raise ValueError("Expected a camera to entity registry ID mapping")
    for entity_id, source in profiles.items():
        if (not valid_camera_id(entity_id)
                or not isinstance(source, str) or not re.fullmatch(r"[0-9a-f]{32}", source)):
            raise ValueError("Expected an exact camera entity and its 32-digit registry ID")
    return dict(profiles)


def yaml_policy(entity_id, profiles, entry):
    # Never substitute a platform unique_id or a device ID for the registry entry ID.
    source = profiles.get(entity_id)
    if source and source == getattr(entry, "id", None):
        return {"origin": "yaml", "mode": "smart", "source": source}
    return None


async def load_policies(store, profiles, lookup):
    saved = await store.async_load()
    # An empty Store is an explicit decision too, e.g. after switching to eco.
    if saved is not None:
        return saved if isinstance(saved, dict) else {}
    if not profiles:
        return {}
    selected = {}
    for entity_id in profiles:
        policy = yaml_policy(entity_id, profiles, lookup(entity_id))
        if policy:
            selected[entity_id] = policy
    await store.async_save(selected)
    return selected

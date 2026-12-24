export function supportsRemotePreview(source) {
    return source === 'tplink' || source === 'kudouding'
}

// Access belongs to the current member and pairing. Recheck it at each
// delivery, including when several viewers share the same camera decoder.
export function cameraAllowed(accessFor, session, source, version, capability) {
    if (!version || !session?.site) return false
    if (session.site.remote && (!supportsRemotePreview(source) ||
        capability !== 'preview' || !session.site.secure)) return false
    if (!accessFor) return !session.site.remote
    const access = accessFor(session)
    return access?.allows(source, version, 'visible') === true &&
        access.allows(source, version, 'preview') === true &&
        (capability === 'preview' || access.allows(source, version, capability) === true)
}

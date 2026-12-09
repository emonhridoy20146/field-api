/** Public API of the auth module. */
export { registerLoginGuard, registerDeviceRevokedCheck, type DeviceRevokedCheck, revokeAllForUser, revokeForDevice, issueTrackingToken, resolveTrackingToken, type LoginGuard, type DeviceInfo, type TrackingTokenProblem } from './service.js';

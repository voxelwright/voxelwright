// Generated from the drivable street fleet and free Delivery Scooter by sf/valet-fleet.mjs.
export const fleetModels = {
  "saloon": "Marconi 3",
  "paymo": "Jäger T-Pose",
  "patrol": "Caliber Interceptor",
  "suv": "Richter K3",
  "steiner": "Steiner 990 Turbo",
  "pious": "Kensho Pious",
  "polygon": "Marconi Polygon",
  "furia": "Toro Furia",
  "adler": "Adler V8 GT",
  "hoshi_wrt": "Hoshi WRT",
  "scooter": "Delivery Scooter"
} as const
/** The fleet's mesh cars (#584): summoned from the release's cars folder, where their mesh files are. */
export const meshFleet: readonly string[] = ["patrol","suv","steiner","pious","polygon","furia","adler","hoshi_wrt"]
/** Vehicles always available for free in the player's Valet (#1087). */
export const freeValetModels: readonly string[] = ["scooter"]

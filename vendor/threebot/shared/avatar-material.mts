export type AvatarMaterialName = "flat" | "fluffy" | "glass";

export function avatarMaterial(value: unknown): AvatarMaterialName {
  return value === "fluffy" || value === "glass" ? value : "flat";
}

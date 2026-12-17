import {
  type APIOverwrite,
  type APIRole,
  OverwriteType,
  PermissionFlagsBits,
} from "discord-api-types/v10";

const ALL_PERMISSIONS = ~0n;

export interface GuildPermissionContext {
  guildId: string;
  ownerId: string;
  roles: ReadonlyMap<string, APIRole>;
  memberId: string;
  memberRoleIds: readonly string[];
}

/**
 * Discord's documented resolution ("Permissions" topic, "Permission Overwrites"): @everyone, then
 * the member's roles, ADMINISTRATOR and ownership short-circuit to everything, then the channel's
 * overwrites in the fixed order @everyone → roles (deny, then allow, aggregated) → member.
 * Threads carry no overwrites of their own: pass the PARENT channel's overwrites for a thread.
 */
export function computeChannelPermissions(
  context: GuildPermissionContext,
  overwrites: readonly APIOverwrite[],
): bigint {
  if (context.ownerId === context.memberId) {
    return ALL_PERMISSIONS;
  }
  let permissions = BigInt(
    context.roles.get(context.guildId)?.permissions ?? "0",
  );
  for (const roleId of context.memberRoleIds) {
    permissions |= BigInt(context.roles.get(roleId)?.permissions ?? "0");
  }
  if (has(permissions, PermissionFlagsBits.Administrator)) {
    return ALL_PERMISSIONS;
  }

  const everyone = overwrites.find(
    (overwrite) => overwrite.id === context.guildId,
  );
  if (everyone) {
    permissions &= ~BigInt(everyone.deny);
    permissions |= BigInt(everyone.allow);
  }

  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const overwrite of overwrites) {
    if (
      overwrite.type === OverwriteType.Role &&
      overwrite.id !== context.guildId &&
      context.memberRoleIds.includes(overwrite.id)
    ) {
      roleDeny |= BigInt(overwrite.deny);
      roleAllow |= BigInt(overwrite.allow);
    }
  }
  permissions &= ~roleDeny;
  permissions |= roleAllow;

  const member = overwrites.find(
    (overwrite) =>
      overwrite.type === OverwriteType.Member &&
      overwrite.id === context.memberId,
  );
  if (member) {
    permissions &= ~BigInt(member.deny);
    permissions |= BigInt(member.allow);
  }
  return permissions;
}

/** Whether @everyone can see the channel: Discord's own notion of a public vs private channel. */
export function everyoneCanView(
  guildId: string,
  roles: ReadonlyMap<string, APIRole>,
  overwrites: readonly APIOverwrite[],
): boolean {
  let permissions = BigInt(roles.get(guildId)?.permissions ?? "0");
  if (has(permissions, PermissionFlagsBits.Administrator)) {
    return true;
  }
  const everyone = overwrites.find((overwrite) => overwrite.id === guildId);
  if (everyone) {
    permissions &= ~BigInt(everyone.deny);
    permissions |= BigInt(everyone.allow);
  }
  return has(permissions, PermissionFlagsBits.ViewChannel);
}

export function has(permissions: bigint, flag: bigint): boolean {
  return (permissions & flag) === flag;
}

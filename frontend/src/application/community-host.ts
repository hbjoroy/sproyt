import type { CircleEmojiStore } from "../circle-emojis";
import type { CircleChatAgentApi } from "../chat-agents";
import type { AgentMemoryApi } from "../agent-memory";
import type { CircleProcessApi } from "../circle-processes";
import type { EnrollmentApi } from "../api";
import { isEnrollmentNotConfigured } from "../api";
import type { Channel, Circle, ClientCommand, ClientCommandArguments } from "../types";
import type { CommunityHost } from "../ui/react/preview-community";
import { ChannelGovernanceApi } from "../channel-governance";
import { connectSoftwareFactory, factoryConnection } from "../factory-setup";
import type { HttpClient } from "../api";
import type { createCommunityRequests } from "./community-requests";

export function createCommunityHost(deps: {
  http?: HttpClient;
  requests: ReturnType<typeof createCommunityRequests>;
  send: <T extends ClientCommand["type"]>(type: T, ...args: ClientCommandArguments<T>) => string | null;
  openDirect(userId: string): string | null;
  openDirectForDelivery?(userId: string): string | null;
  selfId(): string | null;
  channels(): readonly Channel[];
  circles(): ReadonlyMap<string, Circle>;
  slugify(value: string): string;
  channelSlug(circleId: string, name: string): string;
  invitationToken(value: string): string | null;
  enrollment: EnrollmentApi;
  chatAgents?: CircleChatAgentApi;
  agentMemory?: AgentMemoryApi;
  circleEmojis?: CircleEmojiStore;
  circleProcesses?: CircleProcessApi;
}): CommunityHost {
  const governance = deps.http ? new ChannelGovernanceApi(deps.http, deps.selfId, () => deps.requests.generation) : undefined;
  const capture = () => {
    const owner = deps.selfId(), generation = deps.requests.generation;
    return () => {
      if (!owner || owner !== deps.selfId() || generation !== deps.requests.generation)
        throw new Error("Kontoen eller sambandet vart endra. Opne handlinga på nytt.");
    };
  };
  const request: typeof deps.requests.request = async (type, send) => {
    const check = capture(); check();
    const result = await deps.requests.request(type, () => { check(); return send(); });
    check(); return result;
  };
  const circle = (id: string, owner = false) => {
    const value = deps.circles().get(id);
    if (!value || (owner && value.role !== "owner")) throw new Error("Du har ikkje tilgang til denne kretshandlinga.");
    return value;
  };
  const channel = (id: string, owner = false, manager = false) => {
    const value = deps.channels().find(item => item.id === id);
    if (!value || (owner && value.role !== "owner") || (manager && !["owner", "moderator"].includes(value.role))) throw new Error("Du har ikkje tilgang til denne kanalhandlinga.");
    return value;
  };
  const invitationCircle = (id: string) => {
    const value = circle(id);
    if (!["owner", "moderator"].includes(value.role)) throw new Error("Berre eigarar og moderatorar kan invitere til kretsen.");
    return value;
  };
  return {
    channelGovernance: governance ? id => governance.request(id) : undefined,
    factoryConnection: deps.http ? async (channelId, admitted) => {
      const owner = deps.selfId();
      if (!owner || !admitted()) throw new Error("Opne kanalinnstillingane på nytt.");
      channel(channelId);
      return factoryConnection(deps.http!, channelId, owner, admitted);
    } : undefined,
    connectFactory: deps.http ? async (circleId, channelId, admitted) => {
      circle(circleId, true);
      const owner = deps.selfId();
      if (!owner || channel(channelId).circle_id !== circleId || !admitted()) throw new Error("Opne kanalinnstillingane på nytt.");
      await connectSoftwareFactory(deps.http!, circleId, channelId, owner, admitted);
    } : undefined,
    setEventsEnabled: governance ? async (id, enabled) => {
      const result = await governance.request(id, "/events-enabled", { enabled });
      await request("channels_listed", () => deps.send("list_my_channels"));
      return result;
    } : undefined,
    hideChannel: governance ? async (id, hidden) => {
      const result = await governance.request(id, "/hidden", { hidden });
      await request("channels_listed", () => deps.send("list_my_channels"));
      return result;
    } : undefined,
    channelMemberRole: governance ? async (id, userId, role) => {
      const result = await governance.request(id, `/members/${encodeURIComponent(userId)}/role`, { role });
      await request("channels_listed", () => deps.send("list_my_channels"));
      return result;
    } : undefined,
    chatAgents: deps.chatAgents,
    agentMemory: deps.agentMemory,
    circleEmojis: deps.circleEmojis,
    circleProcesses: deps.circleProcesses,
    selfId: deps.selfId,
    users: async () => (await request("users_listed", () => deps.send("list_users"))).payload.users,
    members: async id => (await request("channel_users_listed", () => deps.send("list_channel_users", { channel_id: id }))).payload.users,
    circleMembers: async id => (await request("circle_users_listed", () => deps.send("list_circle_users", { circle_id: id }))).payload.users,
    openDirect: async userId => { if (userId === deps.selfId()) throw new Error("Vel ein annan person."); await request("direct_channel_opened", () => deps.openDirect(userId)); },
    createCircle: async name => {
      if (name.trim().length < 2) throw new Error("Kretsnamnet må ha minst to teikn.");
      // The existing circle_created handler creates Prat exactly once.
      await request("circle_created", () => deps.send("create_circle", { name, slug: deps.slugify(name) }));
    },
    managedCircleMembers: async id => (await request("circle_members_listed", () => deps.send("list_circle_members", {circle_id:id}))).payload.members,
    setCircleMemberRole: async (id,userId,role) => { circle(id,true); await request("circle_member_role_changed",()=>deps.send("set_circle_member_role",{circle_id:id,user_id:userId,role})); },
    renameCircle: async (id, name) => {
      circle(id, true);
      const trimmed = name.trim();
      if (!trimmed || [...trimmed].length > 120) throw new Error("Kretsnamnet må ha 1–120 teikn.");
      await request("circle_renamed", () => deps.send("rename_circle", { circle_id: id, name: trimmed }));
    },
    createChannel: async (id, name, kind, purpose) => {
      if (id) circle(id);
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Skriv eit kanalnamn.");
      // Felles has no circle namespace. Keep its stable, human-readable slug
      // compatible with the established global channel contract.
      const slug = id ? deps.channelSlug(id, trimmed) : deps.slugify(trimmed).replace(/^-+|-+$/g, "");
      if (!slug) throw new Error("Kanalnamnet må innehalde bokstavar eller tal.");
      const created = await request("channel_created", () => deps.send("create_channel", { circle_id: id, name: trimmed, kind, slug }));
      if (!purpose?.trim()) return;
      const description = { channel_id: created.payload.channel.id, description: purpose.trim() };
      try { await request("channel_description_updated", () => deps.send("update_channel_description", description)); }
      catch { throw new Error("Kanalen er laga, men teksten om kva han er til, vart ikkje lagra. Skriv han på nytt under Om kanalen."); }
    },
    joinable: async id => {
      if (id !== null) circle(id);
      const { payload } = await request("joinable_channels_listed", () => deps.send("list_joinable_channels", { circle_id: id }));
      return payload.channels.filter(item => item.channel.circle_id === id)
        .map(item => ({ id: item.channel.id, name: item.channel.name, description: item.description }));
    },
    join: async id => { await request("membership_joined", () => deps.send("join_channel", { channel: { type: "id", value: id } })); },
    leaveChannel: async id => { channel(id); await request("membership_left", () => deps.send("leave_channel", { channel_id: id })); },
    leaveCircle: async id => { if (circle(id).role === "owner") throw new Error("Eigaren kan ikkje forlate kretsen."); await request("circle_left", () => deps.send("leave_circle", { circle_id: id })); },
    deleteCircle: async id => { circle(id, true); await request("circle_deleted", () => deps.send("delete_circle", { circle_id: id })); },
    description: async (id, description) => { channel(id, true); await request("channel_description_updated", () => deps.send("update_channel_description", { channel_id: id, description })); },
    addMember: async (id, userId) => { channel(id, false, true); await request("channel_member_added", () => deps.send("add_channel_member", { channel_id: id, user_id: userId })); },
    invite: async (circleId, channelId, userId) => {
      const check = capture(); check();
      if (channelId) { if (channel(channelId, false, true).circle_id !== circleId) throw new Error("Kanalen høyrer ikkje til denne kretsen."); }
      else invitationCircle(circleId);
      const created = await request("invitation_created", () => deps.send("create_invitation", { target: channelId ? { type: "channel", circle_id: circleId, channel_id: channelId } : { type: "circle", circle_id: circleId } }));
      const token = created.payload.invitation.token;
      check();
      if (userId) {
        const direct = await request("direct_channel_opened", () => deps.openDirectForDelivery ? deps.openDirectForDelivery(userId) : deps.openDirect(userId));
        check();
        await request("message_accepted", () => deps.send("send_message", { channel_id: direct.payload.channel.id, body: `[[invite:${token}]]` }));
      }
      check();
      return `${window.location.origin}/?invite=${encodeURIComponent(token)}`;
    },
    accept: async value => { const token = deps.invitationToken(value); if (!token) throw new Error("Skriv inn ein gyldig invitasjonskode eller lenkje."); await request("invitation_accepted", () => deps.send("accept_invitation", { token })); },
    enroll: async (circleId, email, name) => {
      invitationCircle(circleId);
      try { return await deps.enrollment.create(circleId, { email, displayName: name || undefined }); }
      catch (error) { if (isEnrollmentNotConfigured(error)) throw new Error("Registrering av nye brukarar er ikkje tilgjengeleg enno. Du kan framleis dele ei vanleg kretslenkje."); throw error; }
    },
    enrollGlobal: async (email, name) => {
      try { return await deps.enrollment.createGlobal({ email, displayName: name || undefined }); }
      catch (error) { if (isEnrollmentNotConfigured(error)) throw new Error("Registrering av nye brukarar er ikkje tilgjengeleg enno."); throw error; }
    }
  };
}

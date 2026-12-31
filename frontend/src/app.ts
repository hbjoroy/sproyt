      import { isWriting } from "./ui/react/writing-focus";
      import { createImageGeneration, imagePrompt } from "./imagegen";
      import { avatarActions } from "./avatar-api";
      import { personCardLoader } from "./person-card";
      import { PersonalSpaceApi } from "./personal-space";
      import { uploadMediaChunks } from "./media-upload";
      import { serverMessage } from "./server-message";
      import { ProcessPilotApi } from "./process-pilot";
      import { ThreadPreviewApi } from "./thread-previews";
      import { AgentPlaceLookupApi } from "./agent-place-lookup";
      import { AgentGeoapifyRollApi } from "./agent-geoapify-roll";
      import { WorkItemApi } from "./work-items";
      import { appVersion, createAppUpdate, latestAppVersion, updateAppWorker } from "./app-update";
      import { createShareTarget, shareInbox } from "./share-target";
      import { deviceInstall } from "./device-install";
      import { devicePushStatus } from "./device-push";
      import { SavedEmojiApi } from "./saved-emojis";
      import { nextStatusExpiry, withoutExpiredStatus } from "./profile-status";
import { PersonalEmoji } from "./personal-emoji";
      import { CircleEmojiStore } from "./circle-emojis";
      import { CircleFavorites, ProfileCircleFavoritesApi } from "./circle-favorites";
      import { SavedStatusApi } from "./saved-statuses";
      import { CircleChatAgentApi } from "./chat-agents";
      import { AgentMemoryApi } from "./agent-memory";
      import { AgentLocationApi } from "./agent-locations";
      import { installViewportDiagnostics } from "./ui/viewport-diagnostics";
      import { createApplicationRuntime } from "./application/runtime";
      import { connectionPresentation, createManualConnectionRecovery } from "./connection-presentation";
      import { createCommunityRequests } from "./application/community-requests";
      import { createCommunityHost } from "./application/community-host";
      import { directConversationTitle } from "./direct-conversation";
      import { createAdvancedHost } from "./application/advanced-host";
      import { hasThreadContext, projectConversationSnapshot, type ConversationTimelineItem as TimelineItem } from "./application/conversation-snapshot";
      import { historyPage } from "./application/history-pagination";
      import { createVisibleReadPolicy, readSequencePastDeleted } from "./application/visible-read";
      import { createThreadSummaryState } from "./application/thread-summary-state";
      import { createTimelineScrollController } from "./ui/react/timeline-scroll";
      import { createPendingRequests, type PendingMessage } from "./application/pending-requests";
      import { createInvitationCards, type Invitation } from "./application/invitation-cards";
      import { createComposerController, type ComposerTarget, type ComposerSnapshot } from "./application/composer-controller";
      import { installSproytDesignSystem, setSproytTheme, type SproytThemeMode } from "./ui/design-system";
      import { shouldMountReactInterface } from "./ui/react/development-selector";
      import { AgentApi, EnrollmentApi, HttpClient, HttpError, IntegrationApi, NotificationApi, ProcessApi, isEnrollmentNotConfigured, type CreatedAgent, type ProcessView } from "./api";
      import { requireElement, requireElements } from "./dom";
      import { createConnectionController, resetTransientRequestsAfterDisconnect, shouldForceResume } from "./connection";
      import { createSseSocketFactory } from "./sse-socket";
      import { createDurableOutbox, DurableOutboxError, type DurableMedia, type DurableSend } from "./durable-outbox";
      import { NavigationController, readMessageLink, type MessageLink } from "./navigation";
      import { ChannelEventsApi } from "./channel-events";
      import { ChannelTopicsApi } from "./channel-topics";
      import { ChannelReferenceApi } from "./channel-references";
      import { ChannelTyping } from "./channel-typing";
      import { ChannelWorkApi } from "./channel-work";
      import { CircleProcessApi } from "./circle-processes";
      import { ViewHistory, readViewTarget, type ViewTarget, type ViewPosition } from "./view-history";
      import { managementParent, type ManagementTarget } from "./application/management-target";
      import { clientCapabilities } from "./application/client-capabilities";
      import { createSendAdmissionPolicy } from "./send-admission-wasm";
      import { createSessionController, fetchWithTimeout, sessionRefreshAfterSeconds, type SessionController } from "./session";
      import { isJsonObject, isRecord, mediaFromUpload } from "./types";
      import type { Channel, ChatMessage, Circle, ClientCommand, ClientCommandArguments, JsonObject, MediaObject, Mention, MermaidApi, ThreadComposerState, UploadResponse, UserProfile, UserTask, WireEvent } from "./types";

      type InvitationCache =
        | Readonly<{ status: "pending" }>
        | Readonly<{ status: "missing" | "failed"; message: string }>
        | Readonly<{ status: "resolved"; invitation: Invitation }>;
      type MessageInteraction = Readonly<{ messageId: string; customReaction: string; focusCustomReaction: boolean; focusReactionSummary: boolean }>;
      type PreviewInboxResponseType = "mentions_listed" | "tasks_listed" | "mention_read" | "task_created" | "task_updated";
      type PreviewInboxRequest = Readonly<{
        expected: PreviewInboxResponseType;
        resolve: () => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }>;
      const sendAdmissionPolicy = createSendAdmissionPolicy();
      let refreshDevelopmentPreview = () => {};
      let developmentPreviewActive = false;
      let developmentThreadLoad: { requestId: string | null; rootId: string; loading: boolean; error?: string } | null = null;
      let developmentChannelRevealMessageId: string | null = null;
      let developmentThreadRevealMessageId: string | null = null;
      const developmentReactionRequests = new Map<string, string>();
      let reactionSnapshot: { requestId: string; channelId: string; dirty: boolean } | null = null;
      const developmentReactionErrors = new Map<string, string>();
      const communityRequests = createCommunityRequests();
      const referenceJoinIntents = new Map<string, () => boolean>();
      const previewInboxRequests = new Map<string, PreviewInboxRequest>();
      function isMermaidApi(value: unknown): value is MermaidApi {
        return isRecord(value) && typeof value.initialize === "function" && typeof value.run === "function";
      }
      function channelFromBase(channel: Readonly<{ id: string; slug: string; name: string; kind: Channel["kind"]; circle_id: string | null }>, role: Channel["role"], description = "", directUserId: string | null = null, isDirect = false): Channel {
        return { ...channel, role, description, direct_user_id: directUserId, is_direct: isDirect, latest_sequence: 0, last_read_sequence: 0 };
      }
      function errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : "ukjend feil";
      }

      // The tallest layout seen at this width is the screen without a keyboard.
      let viewportBaseline = { width: 0, height: 0 };
      function syncAppViewportHeight() {
        const viewport = window.visualViewport;
        const layoutHeight = window.innerHeight;
        const visualHeight = viewport?.height ?? layoutHeight;
        // `interactive-widget=resizes-content` asks Chromium to resize the
        // layout viewport for the keyboard. When the layout and visual
        // viewports agree, a fixed app can share that containing block rather
        // than trying to reproduce it from visualViewport.
        //
        // Some engines ignore the viewport hint and only resize the visual
        // viewport. Keep that path for them (and while pinch-zoomed), including
        // its scroll offset. Agreement is only a geometry choice, not a
        // support test for the viewport hint. A one-pixel tolerance avoids
        // switching paths for fractional browser chrome measurements.
        const visualOffsetTop = viewport?.offsetTop ?? 0;
        const layoutMatchesVisual = !viewport || (
          viewport.scale === 1
          && Math.abs(visualOffsetTop) < 1
          && Math.abs(layoutHeight - visualHeight) < 1
        );
        // Keep the smaller fractional height where the browser exposes one so
        // the composer cannot extend a fraction of a pixel below the viewport.
        const height = layoutMatchesVisual ? Math.min(layoutHeight, visualHeight) : visualHeight;
        const offsetTop = layoutMatchesVisual ? 0 : visualOffsetTop;
        // Keep fractional CSS pixels. Rounding the height up can place the
        // composer below the keyboard edge on high-DPI phones.
        document.documentElement.style.setProperty("--app-height", `${height}px`);
        document.documentElement.style.setProperty("--app-offset-top", `${offsetTop}px`);
        document.documentElement.dataset.appViewport = layoutMatchesVisual ? "layout-match" : "visual";

        const width = window.innerWidth;
        viewportBaseline = { width, height: width === viewportBaseline.width ? Math.max(viewportBaseline.height, layoutHeight) : layoutHeight };
        const covered = window.matchMedia("(pointer: coarse)").matches && (viewport?.scale ?? 1) === 1
          && viewportBaseline.height - visualHeight > 140;
        const focused = document.activeElement;
        const writing = Boolean(focused?.matches(".sp-draft-composer textarea"));
        const elsewhere = !writing && Boolean(focused?.matches("input, textarea, [contenteditable]"));
        // Moving from the draft to its own buttons keeps the layout still. Only
        // the keyboard closing, or another field, brings the rows above back.
        const open = covered && (writing || (document.documentElement.dataset.appKeyboard === "composer" && !elsewhere));
        if (open) document.documentElement.dataset.appKeyboard = "composer";
        else delete document.documentElement.dataset.appKeyboard;
      }
      // A resumed app can report its previous height first and correct it
      // without a resize event, so measure once more when it has settled.
      let viewportSettle = 0;
      function settleAppViewport() {
        syncAppViewportHeight();
        window.clearTimeout(viewportSettle);
        viewportSettle = window.setTimeout(syncAppViewportHeight, 350);
      }
      syncAppViewportHeight();
      window.addEventListener("resize", syncAppViewportHeight, { passive: true });
      window.visualViewport?.addEventListener("resize", syncAppViewportHeight, { passive: true });
      window.visualViewport?.addEventListener("scroll", syncAppViewportHeight, { passive: true });
      for (const name of ["pageshow", "orientationchange", "focusin"]) window.addEventListener(name, settleAppViewport, { passive: true });
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") settleAppViewport(); });
      installViewportDiagnostics();

      const serviceWorkerReady = "serviceWorker" in navigator
        ? navigator.serviceWorker.register("/service-worker.js", { scope: "/" }).then(() => navigator.serviceWorker.ready)
        : Promise.resolve(null);
      void serviceWorkerReady.catch(() => {});
      const connectForm = requireElement("#connect-form", HTMLFormElement);
      const sendForm = requireElement("#send-form", HTMLFormElement);
      const composerTools = requireElement("#composer-tools", HTMLElement);
      const channelInput = requireElement("#channel", HTMLInputElement);
      const bodyInput = requireElement("#body", HTMLTextAreaElement);
      const mentionSuggestions = requireElement("#mention-suggestions", HTMLElement);
      const sendButton = requireElement("#send", HTMLButtonElement);
      const attachMediaButton = requireElement("#attach-media", HTMLButtonElement);
      const messageEmojiPicker = requireElement(".emoji-picker", HTMLDetailsElement);
      const statusText = requireElement("#status-text", HTMLInputElement);
      const statusEmoji = requireElement("#status-emoji", HTMLInputElement);
      const currentStatus = requireElement("#current-status", HTMLElement);
      const signupBadge = requireElement("#signup-badge", HTMLElement);
      const notificationSummary = requireElement("#notification-summary", HTMLElement);
      const notificationMode = requireElement("#notification-mode", HTMLSelectElement);
      const notificationDirect = requireElement("#notification-direct", HTMLInputElement);
      const notificationMentions = requireElement("#notification-mentions", HTMLInputElement);
      const notificationNotice = requireElement("#notification-notice", HTMLElement);
      const enableNotifications = requireElement("#enable-notifications", HTMLButtonElement);
      const mediaInput = requireElement("#media-input", HTMLInputElement);
      const mediaPreviews = requireElement("#media-previews", HTMLElement);
      const uploadStatus = requireElement("#upload-status", HTMLElement);
      const mediaLightbox = requireElement("#media-lightbox", HTMLDialogElement);
      const mediaLightboxImage = requireElement("#media-lightbox-image", HTMLImageElement);
      const mediaLightboxCaption = requireElement("#media-lightbox-caption", HTMLElement);
      const threadPanel = requireElement("#thread-panel", HTMLDialogElement);
      const threadMessages = requireElement("#thread-messages", HTMLElement);
      const threadForm = requireElement("#thread-form", HTMLFormElement);
      const threadBody = requireElement("#thread-body", HTMLTextAreaElement);
      const threadEmojiPicker = requireElement("#thread-emoji-picker", HTMLDetailsElement);
      const threadComposerTools = requireElement("#thread-composer-tools", HTMLElement);
      const threadAttachMediaButton = requireElement("#thread-attach-media", HTMLButtonElement);
      const threadMediaInput = requireElement("#thread-media-input", HTMLInputElement);
      const threadMediaPreviews = requireElement("#thread-media-previews", HTMLElement);
      const threadUploadStatus = requireElement("#thread-upload-status", HTMLElement);
      const threadSendButton = requireElement("#thread-send", HTMLButtonElement);
      const circleChannelDialog = requireElement("#circle-channel-dialog", HTMLDialogElement);
      const circleChannelTitle = requireElement("#circle-channel-title", HTMLElement);
      const circleChannelClose = requireElement("#circle-channel-close", HTMLButtonElement);
      const circleJoinableList = requireElement("#circle-joinable-list", HTMLElement);
      const circleChannelCreate = requireElement("#circle-channel-create", HTMLFormElement);
      const managedChannelName = requireElement("#managed-channel-name", HTMLInputElement);
      const managedChannelKind = requireElement("#managed-channel-kind", HTMLSelectElement);
      const createManagedChannel = requireElement("#create-managed-channel", HTMLButtonElement);
      const circleChannelCreateStatus = requireElement("#circle-channel-create-status", HTMLElement);
      const leaveCircleButton = requireElement("#leave-circle", HTMLButtonElement);
      const circleMembershipNotice = requireElement("#circle-membership-notice", HTMLElement);
      const viewModeToggle = requireElement("#view-mode-toggle", HTMLButtonElement);
      const statusEl = requireElement("#status", HTMLElement);
      const connectionStatusText = requireElement("#connection-status-text", HTMLElement);
      const reauthenticateNowButton = requireElement("#reauthenticate-now", HTMLButtonElement);
      const connectionStatusToggle = requireElement("#connection-status-toggle", HTMLButtonElement);
      const connectionStatusDot = requireElement("#connection-status-dot", HTMLElement);
      const messagesEl = requireElement("#messages", HTMLElement);
      const bottomChannelPanel = requireElement("#bottom-channel-panel", HTMLDetailsElement);
      const bottomCirclePanel = requireElement("#bottom-circle-panel", HTMLDetailsElement);
      const bottomChannelToggle = requireElement("#bottom-channel-toggle", HTMLElement);
      const bottomCircleToggle = requireElement("#bottom-circle-toggle", HTMLElement);
      const bottomNavigation = requireElement(".bottom-navigation", HTMLElement);
      const bottomChannelList = requireElement("#bottom-channel-list", HTMLElement);
      const bottomCircleList = requireElement("#bottom-circle-list", HTMLElement);
      const bottomCircleContent = requireElement("#bottom-circle-content", HTMLElement);
      const circleToolDirect = requireElement("#circle-tool-direct", HTMLButtonElement);
      const circleToolShared = requireElement("#circle-tool-shared", HTMLButtonElement);
      const circleToolSettings = requireElement("#circle-tool-settings", HTMLButtonElement);
      const createCircleFromDrawer = requireElement("#create-circle-from-drawer", HTMLButtonElement);
      const circleAdminDialog = requireElement("#circle-admin-dialog", HTMLDialogElement);
      const circleAdminClose = requireElement("#circle-admin-close", HTMLButtonElement);
      const createCircleDialog = requireElement("#create-circle-dialog", HTMLDialogElement);
      const createCircleDialogClose = requireElement("#create-circle-dialog-close", HTMLButtonElement);
      const createCircleForm = requireElement("#create-circle-form", HTMLFormElement);
      const createCircleName = requireElement("#create-circle-name", HTMLInputElement);
      const createCircleStatus = requireElement("#create-circle-status", HTMLElement);
      const circleInviteDialog = requireElement("#circle-invite-dialog", HTMLDialogElement);
      const circleInviteTitle = requireElement("#circle-invite-title", HTMLElement);
      const circleInviteClose = requireElement("#circle-invite-close", HTMLButtonElement);
      const circleInviteSearch = requireElement("#circle-invite-search", HTMLInputElement);
      const circleInviteCount = requireElement("#circle-invite-count", HTMLElement);
      const circleInviteList = requireElement("#circle-invite-list", HTMLElement);
      const circleEnrollmentForm = requireElement("#circle-enrollment-form", HTMLFormElement);
      const circleEnrollmentEmail = requireElement("#circle-enrollment-email", HTMLInputElement);
      const circleEnrollmentName = requireElement("#circle-enrollment-name", HTMLInputElement);
      const createCircleEnrollment = requireElement("#create-circle-enrollment", HTMLButtonElement);
      const createCircleShareLink = requireElement("#create-circle-share-link", HTMLButtonElement);
      const circleInviteLinkActions = requireElement("#circle-invite-link-actions", HTMLElement);
      const circleInviteLink = requireElement("#circle-invite-link", HTMLInputElement);
      const shareCircleInviteLink = requireElement("#share-circle-invite-link", HTMLButtonElement);
      const copyCircleInviteLink = requireElement("#copy-circle-invite-link", HTMLButtonElement);
      const circleInviteStatus = requireElement("#circle-invite-status", HTMLElement);
      const directMessageDialog = requireElement("#direct-message-dialog", HTMLDialogElement);
      const directUser = requireElement("#direct-user", HTMLSelectElement);
      const directMessageStatus = requireElement("#direct-message-status", HTMLElement);
      const openDirect = requireElement("#open-direct", HTMLButtonElement);
      const conversationTitle = requireElement("#conversation-title", HTMLElement);
      const conversationCircle = requireElement("#conversation-circle", HTMLElement);
      const conversationContext = requireElement("#conversation-context", HTMLElement);
      const conversationPeerStatus = requireElement("#conversation-peer-status", HTMLElement);
      const channelPeopleButton = requireElement("#channel-people", HTMLButtonElement);
      const channelDetailsDialog = requireElement("#channel-details-dialog", HTMLDialogElement);
      const channelDetailsClose = requireElement("#channel-details-close", HTMLButtonElement);
      const channelMemberSearch = requireElement("#channel-member-search", HTMLInputElement);
      const channelMemberCount = requireElement("#channel-member-count", HTMLElement);
      const channelMemberList = requireElement("#channel-member-list", HTMLElement);
      const channelDescriptionForm = requireElement("#channel-description-form", HTMLFormElement);
      const channelDescriptionInput = requireElement("#channel-description-input", HTMLTextAreaElement);
      const channelDescriptionStatus = requireElement("#channel-description-status", HTMLElement);
      const circleSelect = requireElement("#circle-select", HTMLSelectElement);
      const circleName = requireElement("#circle-name", HTMLInputElement);
      const circleSlug = requireElement("#circle-slug", HTMLInputElement);
      const channelMemberAdd = requireElement("#channel-member-add", HTMLElement);
      const channelMember = requireElement("#channel-member", HTMLSelectElement);
      const addChannelMember = requireElement("#add-channel-member", HTMLButtonElement);
      const inviteChannelMember = requireElement("#invite-channel-member", HTMLButtonElement);
      const channelMemberStatus = requireElement("#channel-member-status", HTMLElement);
      const channelGrafanaIntegration = requireElement("#channel-grafana-integration", HTMLElement);
      const createGrafanaIntegrationButton = requireElement("#create-grafana-integration", HTMLButtonElement);
      const channelGrafanaSecret = requireElement("#channel-grafana-secret", HTMLElement);
      const grafanaWebhookUrl = requireElement("#grafana-webhook-url", HTMLInputElement);
      const grafanaCredential = requireElement("#grafana-credential", HTMLTextAreaElement);
      const copyGrafanaUrlButton = requireElement("#copy-grafana-url", HTMLButtonElement);
      const copyGrafanaCredentialButton = requireElement("#copy-grafana-credential", HTMLButtonElement);
      const channelGrafanaStatus = requireElement("#channel-grafana-status", HTMLElement);
      const invitationToken = requireElement("#invitation-token", HTMLInputElement);
      const copyInvitation = requireElement("#copy-invitation", HTMLButtonElement);
      const createAgentAccessButton = requireElement("#create-agent-access", HTMLButtonElement);
      const copyAgentCredentialButton = requireElement("#copy-agent-credential", HTMLButtonElement);
      const revokeAgentAccessButton = requireElement("#revoke-agent-access", HTMLButtonElement);
      const agentCredential = requireElement("#agent-credential", HTMLTextAreaElement);
      const agentAccessNotice = requireElement("#agent-access-notice", HTMLElement);
      const onboardingNotice = requireElement("#onboarding-notice", HTMLElement);
      const createCircleButton = requireElement("#create-circle", HTMLButtonElement);
      const createCircleInvitationButton = requireElement("#create-invitation", HTMLButtonElement);
      const acceptInvitationButton = requireElement("#accept-invitation", HTMLButtonElement);
      const deleteCircleButton = requireElement("#delete-circle", HTMLButtonElement);
      const circleButtons = [createCircleButton, createCircleInvitationButton, acceptInvitationButton, deleteCircleButton];
      const exportButton = requireElement("#export-data", HTMLButtonElement);
      const processTitle = requireElement("#process-title", HTMLInputElement);
      const processId = requireElement("#process-id", HTMLInputElement);
      const processView = requireElement("#process-view", HTMLElement);
      const processButtons = ["#enable-heart", "#start-process", "#refresh-process", "#inspect-process", "#process-yes", "#process-no"].map((id) => requireElement(id, HTMLButtonElement));
      const sidebar = requireElement("#sidebar-panel", HTMLElement);
      const appMain = requireElement("main", HTMLElement);
      const desktopSidebarToggle = requireElement("#desktop-sidebar-toggle", HTMLButtonElement);
      const desktopAdvancedEntry = requireElement("#desktop-advanced-entry", HTMLButtonElement);
      const statusEditor = requireElement("#status-editor", HTMLDetailsElement);
      const profileDisplayName = requireElement("#profile-display-name", HTMLInputElement);
      const saveProfileDisplayName = requireElement("#save-profile-display-name", HTMLButtonElement);
      const profileNameNotice = requireElement("#profile-name-notice", HTMLElement);
      const identityDisplayName = requireElement("#identity-display-name", HTMLElement);
      const notificationEditor = requireElement("#notification-editor", HTMLDetailsElement);
      const currentStatusIcon = requireElement(".status-compact-icon", HTMLElement);
      const currentStatusLabel = requireElement(".status-summary-label", HTMLElement);
      const notificationSummaryLabel = requireElement(".notification-summary-label", HTMLElement);
      const mobileNavigationToggle = requireElement("#mobile-navigation-toggle", HTMLButtonElement);
      const composerArea = requireElement(".composer-area", HTMLElement);
      const conversationHeader = requireElement(".conversation-header", HTMLElement);
      const mobileConversationsShortcut = requireElement("#mobile-conversations-shortcut", HTMLButtonElement);
      const mobileActiveConversation = requireElement("#mobile-active-conversation", HTMLButtonElement);
      const mobileActiveConversationLabel = requireElement("#mobile-active-conversation-label", HTMLElement);
      const mobilePeopleShortcut = requireElement("#mobile-people-shortcut", HTMLButtonElement);
      const conversationDrawer = requireElement("#conversation-drawer", HTMLElement);
      const conversationDrawerToggle = requireElement("#conversation-drawer-toggle", HTMLButtonElement);
      const conversationDrawerHeaderToggle = requireElement("#conversation-drawer-header-toggle", HTMLButtonElement);
      const conversationSearch = requireElement("#conversation-search", HTMLInputElement);
      const conversationList = requireElement("#conversation-list", HTMLElement);
      const themeModeToggle = requireElement("#theme-mode-toggle", HTMLButtonElement);
      const sproytApp = requireElement("#sproyt-app", HTMLElement);

      let themeMode = installSproytDesignSystem(sproytApp);
      function renderThemeMode(): void {
        const label = themeMode === "system" ? "systemtema" : themeMode === "dark" ? "mørkt tema" : "lyst tema";
        themeModeToggle.textContent = `Tema: ${themeMode}`;
        themeModeToggle.setAttribute("aria-label", `Brukar ${label}. Byt tema`);
        themeModeToggle.title = `Brukar ${label}. Byt tema`;
      }
      renderThemeMode();
      const chooseThemeMode = (mode: SproytThemeMode) => {
        themeMode = mode;
        setSproytTheme(sproytApp, themeMode);
        renderThemeMode();
        refreshDevelopmentPreview();
      };
      const cycleThemeMode = () => {
        const modes: readonly SproytThemeMode[] = ["system", "light", "dark"];
        chooseThemeMode(modes[(modes.indexOf(themeMode) + 1) % modes.length] ?? "system");
      };
      // The legacy header can be rebuilt while connection state changes. Keep
      // this control delegated until that view is fully migrated to React.
      document.addEventListener("click", (event) => {
        if ((event.target as Element | null)?.closest("#theme-mode-toggle")) cycleThemeMode();
      });

      let sessionController: SessionController;
      const connectionSupervisor = createConnectionController({
        createFallbackSocket: createSseSocketFactory(),
        forceFallback: new URLSearchParams(window.location.search).get("transport") === "sse",
        websocketUrl: () => {
          const protocol = window.location.protocol === "https:" ? "wss" : "ws";
          const url = new URL(`${protocol}://${window.location.host}/ws`);
          const participant = new URLSearchParams(window.location.search).get("participant");
          if (participant) url.searchParams.set("participant", participant);
          return url.toString();
        },
        createRequestId: () => nextRequestId(),
        onCommandSent: (requestId, command) => {
          pendingCommands.set(requestId, command.type);
          if (command.type === "open_direct_channel" || command.type === "expand_direct_channel") {
            directIntents.set(requestId, { owner: currentParticipantId, generation: accountGeneration, navigation: directNavigationEpoch });
            while (directIntents.size > 128) directIntents.delete(directIntents.keys().next().value!);
          }
          if (command.type === "create_circle" || command.type === "create_channel") {
            creationIntents.set(requestId, { command: command.type, owner: currentParticipantId, generation: accountGeneration,
              connectionGeneration: communityRequests.generation, navigation: directNavigationEpoch });
            while (creationIntents.size > 128) creationIntents.delete(creationIntents.keys().next().value!);
          }
          if (command.type === "list_my_channels") latestChannelListRequestId = requestId;
          if (command.type === "list_my_circles") latestCircleListRequestId = requestId;
          if (command.type === "list_mentions") {
            latestMentionListTicket = { requestId, accountGeneration }; mentionsError = "";
          }
          if (command.type === "list_tasks") {
            latestTaskListTicket = { requestId, accountGeneration }; tasksError = "";
          }
          if (command.type === "subscribe_channel") latestSubscriptionRequestId = requestId;
        },
        onBeforeConnect: () => {
          // A WebSocket probe/session handoff can run beside a healthy SSE
          // transport. Its failure must not retire that transport's reads.
          if (!connectionSupervisor.snapshot().connected) resetInboxReadStatus();
          catchUpTargets.clear();
          if (activeChannelId && messagesEl.childElementCount > 0) reconnectScrollOffset = Math.max(0, messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight);
          if (!activeChannelId) requestedChannelSlug = (channelInput.value.trim() || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
        },
        onOpen: (send) => {
          reportClientEvent("websocket_connected");
          if (connectionSupervisor.snapshot().handoffActive && activeChannelId) setConnectionStatus("Gjenopprettar samtalen …");
          send("hello");
          // Candidate bootstrap must not supersede private list tickets owned
          // by the still-active transport before the handoff has succeeded.
          if (!connectionSupervisor.snapshot().handoffActive) {
            send("list_users"); send("list_my_channels"); send("list_my_circles"); send("list_mentions"); send("list_tasks");
          }
          if (activeChannelId) send("subscribe_channel", { channel_id: activeChannelId });
        },
        onEvent: (event) => serverEventMailbox.enqueue(event),
        onUnsupportedProtocol: () => pushSystem("Serveren svarte med ein ukjend protokoll."),
        onStatus: setConnected,
        onConnected: () => {},
        onDisconnected: () => reportClientEvent("websocket_disconnected"),
        onSocketError: () => reportClientEvent("websocket_error"),
        onConnectionLost: () => {
          visibleRead.disconnect();
          disconnectThreadSummaries();
          if (developmentThreadLoad?.loading) {
            developmentThreadLoad.loading = false;
            developmentThreadLoad.error = "Sambandet vart brote. Prøv å laste tråden igjen.";
            refreshDevelopmentPreview();
          }
          finishPendingProfileUpdate("Sambandet vart brote. Namnet er ikkje lagra – prøv igjen.");
          if (pendingCircleCreationRequestId) {
            pendingCircleCreationRequestId = null;
            createCircleForm.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = false;
            if (createCircleDialog.open) createCircleStatus.textContent = "Sambandet vart brote. Namnet er bevart – prøv igjen.";
          }
          if (pendingManagedChannelRequestId) {
            pendingManagedChannelRequestId = null;
            createManagedChannel.disabled = false;
            if (circleChannelDialog.open) circleChannelCreateStatus.textContent = "Sambandet vart brote. Namnet er bevart – prøv igjen.";
          }
          for (const requestId of pendingMessages.keys()) failPendingMessage(requestId, "sambandet vart brote; kontroller samtalen før du prøver igjen");
          for (const requestId of [...pendingThreadReplies.keys()]) failPendingThreadReply(requestId, "sambandet vart brote; kontroller tråden før du prøver igjen");
          failPendingPeopleDirectRequests("Sambandet vart brote. Prøv igjen.");
          communityRequests.reset(); directIntents.clear(); creationIntents.clear();
          pendingDirectChannelUsers.clear();
          failPendingCircleInvitations("Sambandet vart brote. Prøv invitasjonen igjen.");
          resetTransientRequestsAfterDisconnect({ historyRequestIds, pendingCommands, pendingInvitationResponses, pendingInvitationInspections, pendingChannelInvitationRecipients, pendingDirectInvitationMessages }, {
            setHistoryLoading: () => { failHistoryLoad("Sambandet vart brote. Prøv å laste meldingane igjen."); },
            failInspection: (token) => {
              const message = "Invitasjonen kunne ikkje hentast fordi sambandet vart brote. Prøv igjen.";
              invitationInspectionCache.set(token, { status: "failed", message });
              showInvitationError(token, message);
            },
            failInvitationResponse: (token) => showInvitationError(token, "Sambandet vart brote før svaret vart stadfesta. Prøv igjen."),
            failChannelInvitation: () => { channelMemberStatus.textContent = "Sambandet vart brote. Prøv invitasjonen igjen."; }
          });
        },
        onRequestsLost: (requestIds) => {
          for (const requestId of requestIds) {
            creationIntents.delete(requestId);
            visibleRead.fail(requestId);
            failThreadSummaryRequest(requestId, "Sambandet vart brote. Prøv å hente trådane igjen.");
            failPreviewInboxRequest(requestId, "Sambandet vart brote. Prøv igjen.");
            finishPendingProfileUpdate("Sambandet vart brote. Namnet er ikkje lagra – prøv igjen.", requestId);
            if (pendingMessages.has(requestId)) failPendingMessage(requestId, "sambandet vart brote; kontroller samtalen før du prøver igjen");
            if (pendingThreadReplies.has(requestId)) failPendingThreadReply(requestId, "sambandet vart brote; kontroller tråden før du prøver igjen");
            if (requestId === activeHistoryRequestId || requestId === messageLinkHistoryRequestId || requestId === historySubscriptionRequestId) {
              failHistoryLoad("Sambandet vart brote. Prøv å laste meldingane igjen.");
            }
            pendingCommands.delete(requestId);
            failPendingPeopleDirectRequest(requestId, "Sambandet vart brote. Prøv igjen.");
            failPendingCircleInvitationRequest(requestId, "Sambandet vart brote. Prøv invitasjonen igjen.");
            pendingDirectChannelUsers.delete(requestId);
          }
        },
        onUncertainRequests: (requestIds) => {
          for (const requestId of requestIds) markDeliveryUncertain(requestId);
        },
        onAuthenticationFailure: () => sessionController.recoverAuthentication(),
        recover: recoverConnection,
        onHandoffFallback: () => sessionController.schedule(30),
        reportClientEvent: (event) => reportClientEvent(event),
        now: () => Date.now(),
        isVisible: () => document.visibilityState === "visible",
        setTimeout: (callback, milliseconds) => window.setTimeout(callback, milliseconds),
        clearTimeout: (timer) => window.clearTimeout(timer),
        setInterval: (callback, milliseconds) => window.setInterval(callback, milliseconds),
        clearInterval: (timer) => window.clearInterval(timer)
      });
      function sendCommand<Type extends ClientCommand["type"]>(type: Type, ...args: ClientCommandArguments<Type>): string | null {
        return connectionSupervisor.send(type, ...args);
      }
      function resendCommand<Type extends ClientCommand["type"]>(requestId: string, type: Type, ...args: ClientCommandArguments<Type>): string | null {
        return connectionSupervisor.resend(requestId, type, ...args);
      }
      function resendCommandIfSubscribed<Type extends ClientCommand["type"]>(requestId: string, channelId: string, type: Type, ...args: ClientCommandArguments<Type>): string | null {
        return connectionSupervisor.resendIfSubscribed(requestId, channelId, type, ...args);
      }
      // `direct_channel_opened` carries the channel base model rather than a
      // channel-list summary.  Keep the requested peer by request id so the
      // first locally-created DM is immediately classified as a DM too.
      function openDirectChannel(userId: string): string | null {
        const requestId = sendCommand("open_direct_channel", { user_id: userId });
        if (requestId) pendingDirectChannelUsers.set(requestId, userId);
        return requestId;
      }
      let lastBackgroundRecoveryAt = 0;
      let hiddenSince: number | null = document.visibilityState === "hidden" ? Date.now() : null;
      let lastUserActivityAt = Date.now();
      let renderMode: "view" | "raw" = "view";
      let requestNumber = 0;
      const browserSessionId = `browser-${crypto.randomUUID()}`;
      const nextRequestId = (): string => { requestNumber += 1; return `${browserSessionId}-${requestNumber}`; };
      let activeChannelId: string | null = null;
      let activeCircleId: string | null = null;
      let activeRootScope: "shared" | "circle" | "direct" = "shared";
      let activeInboxKind: "unread" | "mentions" | "tasks" | null = null;
      let managedCircleId: string | null = null;
      let pendingCircleCreationRequestId: string | null = null;
      let pendingManagedChannelRequestId: string | null = null;
      let reconnectScrollOffset: number | null = null;
      const navigation = new NavigationController(window.localStorage, window.location, { accountScoped: true });
      const viewHistory = new ViewHistory({ history: window.history, href: () => window.location.href, storage: window.localStorage });
      let pendingViewTarget = readViewTarget(window.location.href);
      let managementTarget: ManagementTarget | null = null;
      let viewNavigationDepth = 0;
      let navigationNotice = "";
      const availableClientFeatures = clientCapabilities(document.querySelector<HTMLMetaElement>('meta[name="sproyt-capabilities"]')?.content);
      const deliveryDirectRequests = new Set<string>();
      const viewFocus = new Map<string, HTMLElement>();
      let captureViewPositions: () => readonly ViewPosition[] = () => [];
      const quietlyNavigate = (action: () => void) => { viewNavigationDepth++; try { action(); } finally { viewNavigationDepth--; } };
      function rememberView(target: ViewTarget, mode: "push" | "replace" = "push") {
        if (viewNavigationDepth || !currentParticipantId) return;
        directNavigationEpoch++;
        const previousEntry = viewHistory.getSnapshot().entryId;
        if (previousEntry && document.activeElement instanceof HTMLElement) {
          viewFocus.set(previousEntry, document.activeElement);
          while (viewFocus.size > 30) viewFocus.delete(viewFocus.keys().next().value!);
        }
        viewHistory.capture(captureViewPositions());
        viewHistory.navigate(target, mode);
        managementTarget = target.kind === "management" ? target.page : null;
        navigationNotice = "";
      }
      function applyView(target: ViewTarget, restored = false): void {
        directNavigationEpoch++;
        persistActiveDraft(); persistThreadDraft();
        pendingThreadRevealMessageId = null;
        managementTarget = target.kind === "management" ? target.page : null;
        navigationNotice = "";
        quietlyNavigate(() => {
          if (target.kind === "management") {
            if (target.page.kind === "community" && target.page.destination.kind === "channel-threads") {
              const channelId = target.page.destination.channelId;
              const channel = knownChannels.find(item => item.id === channelId);
              if (!channel) { navigationNotice = "Denne samtalen er ikkje tilgjengeleg for kontoen din. Vel ei anna samtale."; return; }
              selectChannel(channel);
            }
            return;
          }
          if (target.kind === "directory") return;
          if (target.kind === "inbox") { if (!developmentPreviewActive) showInbox(target.inbox); return; }
          const channel = knownChannels.find(channel => channel.id === target.channelId);
          if (!channel) { navigationNotice = "Denne samtalen er ikkje tilgjengeleg for kontoen din. Vel ei anna samtale."; pendingMessageLink = null; return; }
          pendingMessageLink = null; messageLinkHistoryRequestId = null; messageLinkSearchPages = 0;
          const keepActiveThread = restored && target.threadId === activeThreadRootId
            && channel.id === activeChannelId && channel.id === connectionSupervisor.snapshot().subscribedChannelId;
          selectChannel(channel);
          const hasPosition = restored && viewHistory.getSnapshot().positions.some(p => p.key === `channel:${channel.id}`);
          if (target.messageId && !hasPosition) navigateToMessage({ channelId: channel.id, messageId: target.messageId,
            sequence: target.sequence ?? null, threadId: target.threadId ?? null });
          else if (target.threadId) {
            if (!keepActiveThread) openThread(target.threadId);
          } else closeThreadState();
        });
        refreshDevelopmentPreview();
        if (restored) {
          const entryId = viewHistory.getSnapshot().entryId, owner = currentParticipantId;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const focus = viewFocus.get(entryId);
            if (currentParticipantId === owner && viewHistory.getSnapshot().entryId === entryId && focus?.isConnected && !isWriting())
              focus.focus({ preventScroll: true });
          }));
        }
      }
      function navigateView(target: ViewTarget, mode: "push" | "replace" = "push") {
        // The address waits for the first channel list. What the person chooses meanwhile takes its place.
        if (pendingViewTarget || !currentParticipantId) pendingViewTarget = target;
        rememberView(target, mode); applyView(target);
      }
      function backFromManagement() {
        viewHistory.capture(captureViewPositions());
        if (viewHistory.getSnapshot().canBack) { viewHistory.back(); return; }
        const parent = managementTarget ? managementParent(managementTarget, { channels: knownChannels }) : null;
        if (parent) navigateView({ kind: "management", page: parent }, "replace");
        else if (activeChannelId) navigateView({ kind: "conversation", channelId: activeChannelId }, "replace");
        else navigateView({ kind: "directory", scope: "circles" }, "replace");
      }
      window.addEventListener("popstate", event => {
        pendingViewTarget = null;
        const target = viewHistory.restore(event.state);
        if (target) applyView(target, true);
        else {
          const linked = readViewTarget(window.location.href);
          if (linked) { viewHistory.adopt(linked); applyView(linked); }
          else { navigationNotice = "Denne historikkoppføringa er ikkje tilgjengeleg. Vel ei samtale."; managementTarget = null; refreshDevelopmentPreview(); }
        }
      });
      let pendingMessageLink: MessageLink | null = readMessageLink(window.location);
      let messageLinkHistoryRequestId: string | null = null;
      const messageLinkHistoryRequestIds = new Set<string>();
      let messageLinkSearchPages = 0;
      let pendingThreadRevealMessageId: string | null = null;
      // This is a render cache only. NavigationController is the sole state and
      // persistence owner; UI code refreshes this snapshot after an intent.
      let restoredChannelId = navigation.restoredChannelId;
      let restoredCircleId = navigation.restoredCircleId;
      let currentParticipantId: string | null = null;
      let accountGeneration = 0;
      let directNavigationEpoch = 0;
      const directIntents = new Map<string, { owner: string | null; generation: number; navigation: number }>();
      const creationIntents = new Map<string, { command: "create_circle" | "create_channel"; owner: string | null;
        generation: number; connectionGeneration: number; navigation: number }>();
      let composerScopeGeneration = 0;
      let threadScopeGeneration = 0;
      const composerController = createComposerController({
        snapshot: composerSnapshot,
        changeDraft: changeComposerDraft,
        send: (target) => {
          if (target.parentMessageId !== null) {
            setThreadUploadStatus("", "progress", target.parentMessageId);
            void submitThreadMessage();
          } else void submitChannelMessage();
        }
      });
      const channelComposer = composerController.channel;
      let preparingSends = 0;
      const durableOutbox = createDurableOutbox();
      let durableJournalReady: Promise<readonly DurableSend[]> = Promise.resolve([]);
      const shares = createShareTarget({
        user: () => currentParticipantId,
        upload: async (channelId, file) => {
          if (!knownChannels.some(channel => channel.id === channelId && channel.role !== "observer")) throw new Error("Du har ikkje skriverett i denne kanalen.");
          const response = await postMediaFile(channelId,file,file.name || "shared-image.png",()=>{});
          if (!response.ok) throw new Error(`Biletet kunne ikkje lastast opp (HTTP ${response.status}). Delinga er teken vare på.`);
          const media = mediaFromUpload(await response.json());
          if (!media || media.channel_id !== channelId) throw new Error("Opplastinga gav ugyldige mediedata. Delinga er teken vare på.");
          return { id: media.id, contentType: media.content_type, originalFilename: media.original_filename };
        },
        enqueue: async (admission, owner) => {
          await durableJournalReady;
          if (owner !== currentParticipantId) throw new Error("Innlogginga vart endra. Delinga er ikkje send.");
          // A startup storage failure clears the journal owner. A deliberate
          // retry must reopen it before persisting the same share admission.
          await durableOutbox.setUser(owner);
          if (owner !== currentParticipantId) throw new Error("Innlogginga vart endra. Delinga er ikkje send.");
          if (!knownChannels.some(channel => channel.id === admission.channelId && channel.role !== "observer")) throw new Error("Du har ikkje skriverett i denne kanalen.");
          await durableOutbox.enqueue(admission);
        },
        drop: async requestId => { await durableOutbox.permanentFailure(requestId); },
        dispatch: admission => {
          if (connectionSupervisor.snapshot().subscribedChannelId === admission.channelId) replayDurableSends(admission.channelId);
          else {
            const channel = knownChannels.find(channel => channel.id === admission.channelId);
            if (channel) selectChannel(channel);
          }
        }
      });
      document.addEventListener("click", event => {
        if (!event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
          const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
          if (anchor && !anchor.hasAttribute("data-channel-reference") && !anchor.download && (!anchor.target || anchor.target === "_self")) {
            const url = new URL(anchor.href);
            const target = url.origin === window.location.origin && url.pathname === "/" ? readViewTarget(url.href) : null;
            if (target) { event.preventDefault(); navigateView(target); return; }
          }
        }
        const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href="/auth/logout"]') : null;
        if (!link) return;
        event.preventDefault();
        shares.clear();
        void shareInbox.logout().catch(() => {
          try { sessionStorage.setItem("sproyt-share-logout-warning", "1"); } catch { /* sign-out still proceeds */ }
        }).finally(() => location.assign(link.href));
      }, true);
      navigator.serviceWorker?.addEventListener("message", event => {
        if (event.data?.type === "share-cleanup-warning") {
          try { sessionStorage.setItem("sproyt-share-logout-warning", "1"); } catch { /* optional warning persistence */ }
        }
      });
      try {
        if (sessionStorage.getItem("sproyt-share-logout-warning")) {
          shares.failed("Du er logga ut, men delingar kunne ikkje ryddast lokalt. Eigarbundne delingar blir berre viste til den opphavlege kontoen");
          sessionStorage.removeItem("sproyt-share-logout-warning");
        }
      } catch { /* optional warning persistence */ }
      let requestedChannelSlug = "general";
      const timeline: TimelineItem[] = [];
      const threadReplies = new Map<string, ChatMessage[]>();
      const threadRoots = new Map<string, ChatMessage>();
      const threadSummaryState = createThreadSummaryState();
      const threadSummaries = threadSummaryState.summaries;
      const pendingRequests = createPendingRequests();
      const {
        pendingThreadReplies, pendingCommands, pendingInvitationResponses, pendingInvitationInspections,
        pendingChannelInvitationRecipients, pendingCircleInvitationRecipients, pendingCircleShareInvitations,
        pendingCircleDirectInvitations, pendingDirectInvitationMessages, pendingDirectChannelUsers,
        pendingPeopleDirectRequests, pendingMessages, uncertainMessages, uncertainThreadReplies,
        retriedUncertainRequests, historyRequestIds
      } = pendingRequests;
      let activeThreadRootId: string | null = null;
      const seenMessageIds = new Set<string>();
      const catchUpTargets = new Map<string, number>();
      // Requests from the member browser are independent: a slow DM open must
      // not block another person, the composer, or the rest of the dialog.
      const peopleDirectStatuses = new Map<string, string>();
      const circleInvitePersonStatuses = new Map<string, string>();
      const invitationInspectionCache = new Map<string, InvitationCache>();
      const invalidatedInvitationInspections = new Set<string>();
      const invitationCards = createInvitationCards({
        participantId: () => currentParticipantId,
        inspect: requestInvitationInspection,
        respond: (token, command) => respondToInvitation(token, command,
          command === "accept_invitation" ? "Godtek invitasjonen …" : "Avviser invitasjonen …")
      });
      let latestChannelListRequestId: string | null = null;
      let directActivityRefreshTimer: ReturnType<typeof setTimeout> | null = null;
      let latestCircleListRequestId: string | null = null;
      let directoryChannelsLoaded = false, directoryCirclesLoaded = false, directoryError = "";
      const historyPageSize = 50;
      let historyHasMore = false;
      let historyLoading = false;
      let visibleRead = createVisibleReadPolicy();
      let threadPreviewGeneration = 0;
      let threadSummaryReady = false, threadSummaryLoading = false, threadSummaryError = "";
      let threadSummaryRequestId: string | null = null;
      let threadSummaryTimer: ReturnType<typeof setTimeout> | null = null;
      function clearThreadSummaryTimer() {
        if (threadSummaryTimer !== null) clearTimeout(threadSummaryTimer);
        threadSummaryTimer = null;
      }
      function resetThreadSummaries() {
        threadPreviewGeneration++;
        clearThreadSummaryTimer(); threadSummaryRequestId = null;
        threadSummaryReady = false; threadSummaryLoading = false; threadSummaryError = "";
        threadSummaryState.reset(); visibleRead.disconnect();
      }
      function failThreadSummaryRequest(requestId: string, message: string) {
        threadSummaryState.fail(requestId);
        if (requestId !== threadSummaryRequestId) return;
        clearThreadSummaryTimer(); threadSummaryRequestId = null; threadSummaryLoading = false; threadSummaryError = message;
        refreshDevelopmentPreview();
      }
      function disconnectThreadSummaries() {
        threadSummaryState.disconnect();
        // Roots may change while offline, even when reply counts do not.
        // Hide cached previews immediately and request fresh data on resume.
        threadPreviewGeneration++;
        threadSummaryReady = false;
        clearThreadSummaryTimer(); threadSummaryRequestId = null; threadSummaryLoading = false;
        threadSummaryError = "Sambandet vart brote. Prøv å hente trådane igjen.";
        refreshDevelopmentPreview();
      }
      function requestThreadSummaries(channelId: string | null = activeChannelId) {
        if (!channelId || channelId !== activeChannelId || !currentParticipantId) return;
        clearThreadSummaryTimer();
        const requestId = sendCommand("list_thread_summaries", { channel_id: channelId });
        threadSummaryState.beginList(requestId);
        threadSummaryRequestId = requestId; threadSummaryLoading = !!requestId;
        threadSummaryError = requestId ? "" : "Ikkje tilkopla. Prøv å hente trådane igjen.";
        if (requestId) threadSummaryTimer = setTimeout(() => failThreadSummaryRequest(requestId, "Trådane kunne ikkje hentast. Prøv igjen."), 20_000);
        refreshDevelopmentPreview();
      }
      const legacyChannelScroll = createTimelineScrollController({ onNearStart: loadOlderHistory, onVisibleMessages: acknowledgeVisible });
      const legacyThreadScroll = createTimelineScrollController({ onVisibleMessages: acknowledgeVisible });
      legacyChannelScroll.viewportRef(messagesEl);
      legacyThreadScroll.viewportRef(threadMessages);
      threadMessages.addEventListener("scroll", legacyThreadScroll.onScroll, { passive: true });
      let historyBefore: number | null = null;
      let historyError: string | undefined;
      let activeHistoryRequestId: string | null = null;
      let historySubscriptionRequestId: string | null = null;
      let latestSubscriptionRequestId: string | null = null;
      let historyTimer: ReturnType<typeof setTimeout> | null = null;
      let mermaidPromise: Promise<MermaidApi> | null = null;
      let knownChannels: Channel[] = [];
      let knownUsers: UserProfile[] = [];
      const knownCircleUsers = new Map<string, UserProfile[]>();
      const knownChannelUsers = new Map<string, UserProfile[]>();
      const channelNotificationIds = new Set<string>();
      const pendingChannelNotificationIds = new Set<string>();
      const channelNotificationErrors = new Map<string, string>();
      let knownMentions: Mention[] = [];
      let knownTasks: UserTask[] = [];
      type InboxReadTicket = { requestId: string; accountGeneration: number };
      let latestMentionListTicket: InboxReadTicket | null = null;
      let latestTaskListTicket: InboxReadTicket | null = null;
      let mentionsReady = false, mentionsError = "";
      let tasksReady = false, tasksError = "";
      function resetInboxReadStatus(): void {
        latestMentionListTicket = null; latestTaskListTicket = null;
        mentionsReady = false; mentionsError = ""; tasksReady = false; tasksError = "";
        for (const [requestId, request] of previewInboxRequests) {
          if (request.expected === "mentions_listed" || request.expected === "tasks_listed")
            failPreviewInboxRequest(requestId, "Innboksen må hentast på nytt.");
        }
      }
      function currentInboxRead(requestId: string | undefined, ticket: InboxReadTicket | null): boolean {
        return Boolean(ticket && ticket.requestId === requestId && ticket.accountGeneration === accountGeneration);
      }
      const knownCircles = new Map<string, Circle>();
      let conversationQuery = conversationSearch.value;
      let temporaryAgentId: string | null = null;
      let pendingMedia: MediaObject[] = [];
      const channelUploads = new Map<string, { count: number; status: string; kind: string }>();
      const threadComposerStates = new Map<string, ThreadComposerState>();
      const messageReactions = new Map<string, Map<string, ReactionSummary>>();
      const reactionEmojis = [...document.querySelectorAll("#message-emoji-options [data-emoji]")]
        .filter((button): button is HTMLButtonElement => button instanceof HTMLButtonElement)
        .map((button) => button.dataset.emoji).filter((emoji): emoji is string => emoji !== undefined);
      let mentionMatches: UserProfile[] = [];
      let selectedMentionIndex = 0;
      let activeMention: Readonly<{ start: number; end: number }> | null = null;
      let composerHasFocus = false;
      let composerComposing = false;
      const statusDraft = { emoji: "", text: "", dirty: false };
      let profileDisplayNameDirty = false;
      let pendingProfileUpdateRequestId: string | null = null;
      const previewProfileRequests = new Map<string, { type: "profile_updated" | "status_updated"; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
      const usesDesktopComposerKeys = window.matchMedia("(any-hover: hover) and (any-pointer: fine)");

      function syncRenderedNavigation(): void {
        const snapshot = navigation.snapshot;
        activeChannelId = snapshot.activeChannelId;
        activeCircleId = snapshot.activeCircleId;
        activeRootScope = snapshot.activeRootScope;
        restoredChannelId = snapshot.restoredChannelId;
        restoredCircleId = snapshot.restoredCircleId;
      }

      const applicationRuntime = createApplicationRuntime(renderServerEvent);
      const applicationStore = applicationRuntime.store;
      // Read-only integration seam for the React presentation adapter. The
      // current rendering and all command/state ownership remain unchanged.
      export function getConversationSnapshot() {
        return projectConversationSnapshot({
          channels: knownChannels, circles: knownCircles,
          activeChannelId, activeCircleId, activeRootScope, activeInboxKind,
          query: conversationQuery, timeline, threadReplies, threadRoots,
          threadSummaries, threadPreviewGeneration, threadSummaryStatus: { ready: threadSummaryReady, loading: threadSummaryLoading, error: threadSummaryError },
          activeThreadRootId, historyLoading, historyHasMore, historyError,
          waitingForMessageLink: pendingMessageLink !== null,
          connection: applicationStore.snapshot.connection,
          channelNotificationIds, pendingChannelNotificationIds, channelNotificationErrors, directChannelLabel,
          directoryReady: directoryChannelsLoaded && directoryCirclesLoaded, directoryError
        });
      }
      const sessionBroadcast = typeof BroadcastChannel === "function" ? new BroadcastChannel("sproyt-session-refresh-v1") : null;
      sessionController = createSessionController({
        fetch: window.fetch.bind(window), storage: window.localStorage, broadcast: sessionBroadcast,
        now: () => Date.now(), setTimeout: (callback, milliseconds) => window.setTimeout(callback, milliseconds), clearTimeout: (timer) => window.clearTimeout(timer),
        withLock: navigator.locks ? async (wait, operation) => navigator.locks.request("sproyt-session-refresh", wait ? {} : { ifAvailable: true }, async (lock) => lock ? operation() : "busy") : null,
        visibility: () => document.visibilityState, isConnectionOpen: () => connectionSupervisor.snapshot().connected,
        lastUserActivityAt: () => lastUserActivityAt, onRefreshDueAt: (refreshDueAt) => applicationStore.updateSession({ refreshDueAt }), onStatus: setConnectionStatus,
        onSessionRotated: () => connectionSupervisor.replaceAfterSessionRefresh(), onReconnectNeeded: (reason) => connectionSupervisor.scheduleReconnect(1006, reason),
        onLoginRequired: () => window.location.assign("/auth/login"), onReauthenticationRequired: (required) => {
          applicationStore.updateSession({ reauthenticationRequired: required });
          reauthenticateNowButton.hidden = !required;
        }, reportClientEvent, browserSessionId
      });
      reauthenticateNowButton.addEventListener("click", reauthenticateNow);
      const http = new HttpClient({
        fetch: window.fetch.bind(window),
        refreshSession: () => sessionController.refresh(true),
        participant: () => new URLSearchParams(window.location.search).get("participant")
      });
      const avatars = avatarActions(http, () => currentParticipantId, () => accountGeneration);
      const loadPersonCard = personCardLoader(http, () => currentParticipantId, () => accountGeneration);
      const personalSpace = new PersonalSpaceApi(http, () => currentParticipantId, () => accountGeneration);
      const channelEvents = new ChannelEventsApi(http, () => currentParticipantId, () => accountGeneration);
      const channelTopics = new ChannelTopicsApi(http, () => currentParticipantId, () => accountGeneration);
      const channelReferences = new ChannelReferenceApi(http);
      const channelTyping = new ChannelTyping(http, () => currentParticipantId, () => activeChannelId);
      async function openPersonalSpace(owner: string): Promise<void> {
        const epoch = directNavigationEpoch;
        const account = accountGeneration;
        if (owner !== currentParticipantId) return;
        let channel = knownChannels.find(item => item.is_personal);
        if (!channel) {
          const base = await personalSpace.open(owner);
          if (owner !== currentParticipantId || account !== accountGeneration) return;
          channel = knownChannels.find(item => item.id === base.id);
          if (!channel) {
            channel = { ...channelFromBase(base, "member"), is_personal: true };
            knownChannels.push(channel);
          }
          sendCommand("list_my_channels");
        }
        if (epoch === directNavigationEpoch) navigateView({ kind: "conversation", channelId: channel.id });
      }
      const imageGeneration = createImageGeneration({
        http, before: sendForm, toolbar: composerTools, identity: () => currentParticipantId || "", connected: () => connectionSupervisor.snapshot().connected,
        channel: () => activeChannelId || "", channelName: (id) => knownChannels.find(channel => channel.id === id)?.name || "Opphavleg kanal",
        restorePrompt: (draft, channelId, rootId) => {
          if (rootId) {
            const existing = threadComposerStates.get(rootId);
            const current = existing?.draft ?? navigation.restoreThreadDraft(channelId, rootId);
            if (current.trim()) return false;
            navigation.persistThreadDraft(channelId, rootId, draft);
            if (existing) existing.draft = draft;
            if (activeChannelId === channelId && activeThreadRootId === rootId) syncThreadComposer();
          } else {
            const current = activeChannelId === channelId ? channelComposer.draft : navigation.restoreChannelDraft(channelId);
            if (current.trim()) return false;
            navigation.persistChannelDraft(channelId, draft);
            if (activeChannelId === channelId) { channelComposer.draft = draft; syncComposerState(); }
          }
          refreshDevelopmentPreview();
          return true;
        },
        attach: (media, rootId) => {
          if (rootId) {
            const state = threadComposerState(rootId);
            if (!state) return false;
            if (!state.media.some(item => item.id === media.id)) state.media.push(media);
            if (rootId === activeThreadRootId) renderThreadMediaPreviews();
            refreshDevelopmentPreview();
          } else {
            if (!pendingMedia.some(item => item.id === media.id)) pendingMedia.push(media);
            renderMediaPreviews();
            if (!developmentPreviewActive) bodyInput.focus();
          }
          return true;
        }
      });
      const favoriteCircles = new CircleFavorites(new ProfileCircleFavoritesApi(http), () => currentParticipantId);
      const threadPreviews = new ThreadPreviewApi(http);
      const agentPlaceLookup = new AgentPlaceLookupApi(http);
      const agentGeoapifyRoll = new AgentGeoapifyRollApi(http);
      const personalEmoji = new PersonalEmoji(http, new SavedEmojiApi(http), () => currentParticipantId);
      const circleEmojis = new CircleEmojiStore(http, () => currentParticipantId, () => accountGeneration);
      const savedStatusesApi = new SavedStatusApi(http);
      const notificationsApi = new NotificationApi(http);
      imageGeneration.subscribe(() => refreshDevelopmentPreview());
      const processesApi = new ProcessApi(http);
      const agentsApi = new AgentApi(http);
      const circleChatAgentsApi = new CircleChatAgentApi(http);
      const agentMemoryApi = new AgentMemoryApi(http);
      const agentLocationApi = new AgentLocationApi(http);
      const integrationsApi = new IntegrationApi(http);
      const enrollmentApi = new EnrollmentApi(http);
      const processPilotApi = new ProcessPilotApi(http, () => currentParticipantId ?? "");
      const workItemsApi = new WorkItemApi(http, () => currentParticipantId ?? "");
      const editedTasks = new Set<HTMLElement>();
      let updateComposition = false;
      document.addEventListener("compositionstart", () => { updateComposition = true; });
      document.addEventListener("compositionend", () => { updateComposition = false; });
      document.addEventListener("input", event => {
        const field = event.target;
        if (field instanceof HTMLElement) {
          const task = field.closest<HTMLElement>(".sp-work-item-task, .sp-process-task");
          if (task) editedTasks.add(task);
        }
      });
      const appUpdate = createAppUpdate({
        currentVersion: appVersion(document, location.href), storage: sessionStorage,
        latestVersion: latestAppVersion,
        updateWorker: () => updateAppWorker(serviceWorkerReady),
        reload: () => location.reload(),
        prepare: async () => {
          if (!shares.canReload()) throw new Error("Vent til delinga er lagra eller sendinga er avklart før du oppdaterer appen.");
          await durableJournalReady;
          if (!shares.canReload() || preparingSends || http.pendingWrites || imageGeneration.getSnapshot().busy
            || [...channelUploads.values()].some(upload => upload.count > 0)
            || [...threadComposerStates.values()].some(state => state.uploadCount > 0))
            throw new Error("Vent til opplastinga eller innsendinga er ferdig før du oppdaterer appen.");
          if (pendingMedia.length || [...threadComposerStates.values()].some(state => state.media.length > 0))
            throw new Error("Send eller fjern dei valde vedlegga før du oppdaterer appen. Tekstutkast blir tekne vare på.");
          if (updateComposition || composerComposing || [...threadComposerStates.values()].some(state => state.composing))
            throw new Error("Fullfør teksten du skriv før du oppdaterer appen.");
          const otherDialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")]
            .some(dialog => dialog.getAttribute("aria-label") !== "Meny og innstillingar" && !dialog.querySelector('button[data-app-update]'));
          if (otherDialog || [...editedTasks].some(task => task.isConnected && !["completed", "cancelled", "failed"].includes(task.dataset.taskStatus ?? "") && task.dataset.appUpdateRecoverable !== "true"))
            throw new Error("Fullfør redigeringa først, så kan du oppdatere appen utan å miste arbeidet.");
          const durableIds = new Set(durableOutbox.pending().map(entry => entry.requestId));
          if ([...pendingMessages.keys(), ...uncertainMessages.keys(), ...pendingThreadReplies.keys(), ...uncertainThreadReplies.keys()].some(id => !durableIds.has(id))
            || !workItemsApi.canReload() || !processPilotApi.canReload())
            throw new Error("Ei innsending er ikkje trygt lagra enno. Avklar ho før du oppdaterer appen.");
          if ([...pendingCommands.values()].some(command => !/^(list_|load_|get_|subscribe_|mark_|send_message$|send_thread_reply$|hello$|ping$)/.test(command)))
            throw new Error("Vent til endringa er stadfesta før du oppdaterer appen.");
          persistActiveDraft(); persistThreadDraft();
          if (activeChannelId && (navigation.restoreChannelDraft(activeChannelId) !== channelComposer.draft
            || navigation.persistedChannelId !== activeChannelId))
            throw new Error("Utkastet eller kanalvalet kunne ikkje lagrast. Oppdateringa er utsett.");
          for (const [rootId, state] of threadComposerStates) {
            if (!state.draft) continue;
            const root = threadRoots.get(rootId) ?? timeline.find(item => item.type === "message" && item.message.id === rootId);
            const channelId = root && "message" in root ? root.message.channel_id : root && "channel_id" in root ? root.channel_id : null;
            if (!channelId || navigation.restoreThreadDraft(channelId, rootId) !== state.draft)
              throw new Error("Trådutkastet kunne ikkje lagrast. Oppdateringa er utsett.");
          }
          return { owner: currentParticipantId ?? "", positions: [] };
        }
      });

      const serverEventMailbox = applicationRuntime;

      function persistActiveDraft() {
        navigation.persistChannelDraft(activeChannelId, channelComposer.draft);
      }

      function composerSnapshot(target: ComposerTarget): ComposerSnapshot {
        const isThread = target.parentMessageId !== null;
        const state = isThread ? threadComposerState(target.parentMessageId) : null;
        const matches = target.channelId === activeChannelId && (!isThread || target.parentMessageId === activeThreadRootId);
        const connection = connectionSupervisor.snapshot();
        const threadRoot = isThread ? timeline.find((item): item is Readonly<{ type: "message"; message: ChatMessage }> => item.type === "message" && item.message.id === target.parentMessageId)?.message
          ?? threadRoots.get(target.parentMessageId!) : undefined;
        const deletedThread = Boolean(threadRoot?.deleted_at);
        const writable = matches && connection.connected && connection.subscribedChannelId === target.channelId && !deletedThread;
        const pending = isThread ? hasPendingThreadReply(target.parentMessageId)
          : [...pendingMessages.values(), ...uncertainMessages.values()].some(item => item.channelId === target.channelId);
        const upload = channelUploads.get(target.channelId);
        return {
          value: matches ? (isThread ? state?.draft ?? "" : channelComposer.draft) : "",
          disabled: !writable,
          busy: imageGeneration.getSnapshot().busy || pending || (isThread ? composerController.threadReadOnly || (state?.uploadCount ?? 0) > 0
            : channelComposer.readOnly || (upload?.count ?? 0) > 0),
          sendOnEnter: usesDesktopComposerKeys.matches,
          media: isThread ? state?.media ?? [] : pendingMedia.filter(media => media.channel_id === target.channelId),
          uploadStatus: isThread ? (state?.statusKind !== "error" ? state?.status : undefined) : (upload?.kind !== "error" ? upload?.status : undefined),
          error: isThread ? (state?.statusKind === "error" ? state.status : undefined) : (upload?.kind === "error" ? upload.status : undefined)
        };
      }

      function changeComposerDraft(target: ComposerTarget, value: string): void {
        if (target.parentMessageId !== null) {
          const state = threadComposerState(target.parentMessageId);
          if (!state) return;
          state.draft = value;
          persistThreadDraft(target.parentMessageId, target.channelId);
          syncThreadComposer();
        } else {
          channelComposer.draft = value;
          persistActiveDraft();
          syncComposerState();
        }
      }

      function restoreActiveDraft() {
        channelComposer.draft = navigation.restoreChannelDraft(activeChannelId);
        syncComposerState();
      }

      function persistThreadDraft(rootId: string | null = activeThreadRootId, channelId: string | null = activeChannelId) {
        if (!rootId || !channelId) return;
        const state = threadComposerStates.get(rootId);
        if (!state) return;
        navigation.persistThreadDraft(channelId, rootId, state.draft);
      }

      function reauthenticateNow(): void {
        persistActiveDraft();
        persistThreadDraft();
        sessionController.reauthenticateNow();
      }

      function restoreThreadDraft(rootId: string, channelId: string): string {
        return navigation.restoreThreadDraft(channelId, rootId);
      }

      function clearThreadDraft(rootId: string | null, channelId: string | null): void {
        if (!rootId || !channelId) return;
        navigation.clearThreadDraft(channelId, rootId);
      }

      function activeChannelMedia() {
        return pendingMedia.filter((media) => media.channel_id === activeChannelId);
      }

      function durableMedia(media: readonly MediaObject[]): readonly DurableMedia[] {
        return media.map((item) => ({ id: item.id, contentType: item.content_type, originalFilename: item.original_filename }));
      }

      function rememberedMedia(channelId: string, parentMessageId: string | null, media: readonly DurableMedia[]): MediaObject[] {
        return media.map((item) => ({ id: item.id, name: item.originalFilename, original_filename: item.originalFilename, content_type: item.contentType, channel_id: channelId, ...(parentMessageId ? { parent_message_id: parentMessageId } : {}) }));
      }

      function rememberRecoveredSend(entry: DurableSend): void {
        const mediaIds = entry.media.map((item) => item.id);
        if (entry.parentMessageId) {
          if (!pendingThreadReplies.has(entry.requestId) && !uncertainThreadReplies.has(entry.requestId)) {
            uncertainThreadReplies.set(entry.requestId, { rootId: entry.parentMessageId, channelId: entry.channelId, body: entry.body, draft: entry.draft, mediaIds });
          }
          const state = threadComposerState(entry.parentMessageId);
          if (state && state.media.length === 0) state.media = rememberedMedia(entry.channelId, entry.parentMessageId, entry.media);
          return;
        }
        if (!pendingMessages.has(entry.requestId) && !uncertainMessages.has(entry.requestId)) {
          uncertainMessages.set(entry.requestId, { channelId: entry.channelId, body: entry.body, draft: entry.draft, mediaIds });
        }
        if (!pendingMedia.some((item) => mediaIds.includes(item.id))) pendingMedia.push(...rememberedMedia(entry.channelId, null, entry.media));
      }

      function replayDurableSends(channelId: string): void {
        let replayedActiveMessage = false;
        for (const entry of durableOutbox.pending()) {
          if (entry.channelId !== channelId) continue;
          if (entry.source === "share-target" || shares.isShare(entry.requestId)) {
            if (!shares.canReplay(entry.requestId)) continue;
            resendCommandIfSubscribed(entry.requestId, entry.channelId, "send_message", { channel_id: entry.channelId, body: entry.body });
            continue;
          }
          rememberRecoveredSend(entry);
          const payload = entry.parentMessageId
            ? { channel_id: entry.channelId, parent_message_id: entry.parentMessageId, body: entry.body }
            : { channel_id: entry.channelId, body: entry.body };
          if (resendCommand(entry.requestId, "send_message", payload)) {
            retriedUncertainRequests.add(entry.requestId);
            if (entry.parentMessageId === null && activeChannelId === channelId) { channelComposer.readOnly = true; replayedActiveMessage = true; }
            if (entry.parentMessageId && activeThreadRootId === entry.parentMessageId) composerController.threadReadOnly = true;
          }
        }
        if (replayedActiveMessage) setConnected(connectionSupervisor.snapshot().connected, "Avklarer sendinga …");
        syncComposerState();
      }

      async function persistThenSend(input: Readonly<{ channelId: string; parentMessageId: string | null; body: string; draft: string; media: readonly MediaObject[] }>): Promise<Readonly<{ requestId: string; dispatched: boolean; durable: boolean }> | null> {
        preparingSends++;
        try {
        const requestId = nextRequestId();
        let durable = true;
        try {
          await durableOutbox.enqueue({ requestId, channelId: input.channelId, parentMessageId: input.parentMessageId, body: input.body, draft: input.draft, media: durableMedia(input.media) });
        } catch (error) {
          const detail = error instanceof DurableOutboxError ? error.message : "Kunne ikkje lagre meldinga trygt.";
          if (error instanceof DurableOutboxError && (error.problem === "capacity" || error.problem === "identity")) {
            setConnected(connectionSupervisor.snapshot().connected, `Meldinga er ikkje send: ${detail}`);
            return null;
          }
          // IndexedDB can be unavailable or evicted in installed iOS PWAs. Do
          // not turn that into a hard composer lock: send with the same id and
          // state the reduced recovery guarantee visibly.
          durable = false;
          setConnectionStatus(`Mellombels lagring feila (${detail}). Sender utan gjenoppretting etter app-avslutting.`);
        }
        const payload = input.parentMessageId
          ? { channel_id: input.channelId, parent_message_id: input.parentMessageId, body: input.body }
          : { channel_id: input.channelId, body: input.body };
        // Read readiness after persistence. The earlier check made before the
        // IndexedDB await could become stale during a channel switch, resume,
        // or session socket handoff.
        const transport = connectionSupervisor.snapshot();
        const dispatched = sendAdmissionPolicy.admit(input.channelId, {
          connected: transport.connected,
          subscribedChannelId: transport.subscribedChannelId,
          handoffActive: transport.handoffActive
        }) === "dispatch_now" && resendCommandIfSubscribed(requestId, input.channelId, "send_message", payload) !== null;
        return { requestId, dispatched, durable };
        } finally { preparingSends--; }
      }

      function resizeComposer() {
        const styles = window.getComputedStyle(bodyInput);
        const minimum = Number.parseFloat(styles.minHeight);
        const maximum = Number.parseFloat(styles.maxHeight);
        bodyInput.style.height = "auto";
        const height = channelComposer.draft.length === 0
          ? minimum
          : Math.min(bodyInput.scrollHeight, maximum);
        bodyInput.style.height = `${height}px`;
        bodyInput.style.overflowY = channelComposer.draft.length > 0 && bodyInput.scrollHeight > maximum
          ? "auto"
          : "hidden";
      }

      function syncComposerState() {
        if (developmentPreviewActive) { refreshDevelopmentPreview(); return; }
        if (bodyInput.value !== channelComposer.draft) bodyInput.value = channelComposer.draft;
        bodyInput.readOnly = channelComposer.readOnly;
        const expanded = composerHasFocus
          || channelComposer.draft.length > 0
          || activeChannelMedia().length > 0
          || uploadStatus.textContent.length > 0
          || !mentionSuggestions.hidden;
        sendForm.classList.toggle("is-expanded", expanded);
        composerTools.hidden = !composerHasFocus;
        resizeComposer();
        refreshDevelopmentPreview();
      }

      function closeComposerToolsAfterFocusLeaves() {
        window.setTimeout(() => {
          if (sendForm.contains(document.activeElement)) return;
          composerHasFocus = false;
          messageEmojiPicker.open = false;
          closeMentionSuggestions();
          syncComposerState();
        }, 0);
      }

      function setActiveCircle(circleId: string | null): void {
        if (!circleId) return;
        navigation.setActiveCircle(circleId);
        syncRenderedNavigation();
      }

      function clearActiveCircle(circleId: string | null = null): void {
        navigation.clearActiveCircle(circleId);
        syncRenderedNavigation();
      }

      function restoreActiveCircle() {
        const fallback = navigation.restoreActiveCircle(knownCircles.keys(), circleSelect.value || null);
        syncRenderedNavigation();
        if (!fallback) {
          circleSelect.value = "";
          return null;
        }
        circleSelect.value = fallback;
        return fallback;
      }

      function rememberCircleChannel(channel: Channel): void {
        navigation.rememberCircleChannel(channel);
      }

      function forgetCircleChannel(circleId: string): void {
        navigation.forgetCircleChannel(circleId);
      }

      function preferredCircleChannel(circleId: string, channels: Channel[] = knownChannels): Channel | undefined {
        return navigation.preferredCircleChannel(circleId, channels);
      }

      const lastRecoveryTelemetryAt = new Map<string, number>();
      function reportClientEvent(event: string): void {
        if (event === "resume_recovery" || event === "connect_timeout" || event === "liveness_timeout") {
          const now = Date.now();
          if (now - (lastRecoveryTelemetryAt.get(event) ?? 0) < 30_000) return;
          lastRecoveryTelemetryAt.set(event, now);
        }
        const participant = new URL(window.location.href).searchParams.get("participant");
        const query = participant ? `?participant=${encodeURIComponent(participant)}` : "";
        fetch(`/api/v1/client-events${query}`, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event })
        }).catch(() => {});
      }

      async function recoverConnection(replaceOpenSocket = false) {
        return connectionSupervisor.recover(async (connection) => {
          let response;
          try {
            response = await fetchWithTimeout(window.fetch.bind(window), window.setTimeout.bind(window), window.clearTimeout.bind(window), "/auth/session", {
              credentials: "same-origin",
              cache: "no-store",
              headers: { "accept": "application/json" }
            });
          } catch (_) {
            connectionSupervisor.scheduleReconnect(1006, "ventar på nett");
            return;
          }
          if (response.status === 401) {
            await sessionController.recoverAuthentication();
            return;
          }
          if (!response.ok) {
            connectionSupervisor.scheduleReconnect(response.status, "kunne ikkje kontrollere økta");
            return;
          }
          sessionController.schedule(sessionRefreshAfterSeconds(await response.json()));
          if (!connection.connected || connection.closing) {
            connectionSupervisor.connect(true);
          } else if (replaceOpenSocket) {
            connectionSupervisor.connect(true, true);
          }
        });
      }

      let manualRecoveryPending = false;
      const retryConnection = createManualConnectionRecovery({
        authenticationRequired: () => applicationStore.snapshot.session.reauthenticationRequired,
        recover: () => recoverConnection(true),
        onPending: pending => { manualRecoveryPending = pending; refreshDevelopmentPreview(); }
      });

      function resumeAfterBackground(force = false) {
        if (document.visibilityState === "hidden") return;
        const now = Date.now();
        if (!shouldForceResume(now, hiddenSince, force)) return;
        if (now - lastBackgroundRecoveryAt < 5_000) return;
        lastBackgroundRecoveryAt = now;
        // iOS may retain an OPEN WebSocket after sleep although its TCP path
        // has vanished. Do not attempt a normal token handoff in that state:
        // discard it, unlock any pending composer request, and resubscribe on
        // a fresh generation. The old socket can no longer mutate UI state.
        connectionSupervisor.recoverAfterResume();
        recoverConnection(false)
          .catch(() => connectionSupervisor.scheduleReconnect(1006, "kunne ikkje gjenopprette sambandet"));
      }

      function noteUserActivity() {
        lastUserActivityAt = Date.now();
      }

      window.addEventListener("pointerdown", noteUserActivity, { passive: true });
      window.addEventListener("keydown", noteUserActivity, { passive: true });
      window.addEventListener("input", noteUserActivity, { passive: true });

      window.addEventListener("pageshow", (event) => resumeAfterBackground(event.persisted));
      window.addEventListener("focus", () => { resumeAfterBackground(false); connectionSupervisor.probeWebsocket(); });
      window.addEventListener("online", () => { resumeAfterBackground(true); connectionSupervisor.probeWebsocket(); refreshDevelopmentPreview(); });
      window.addEventListener("offline", () => refreshDevelopmentPreview());
      window.addEventListener("pageshow", refreshVisibleInvitationCards);
      window.addEventListener("focus", refreshVisibleInvitationCards);
      window.addEventListener("focus", () => { void favoriteCircles.refresh(false); });

      function renderMediaPreviews() {
        mediaPreviews.replaceChildren(...activeChannelMedia().map((media) => {
          const item = document.createElement("span");
          item.className = "media-preview";
          const label = document.createElement("span");
          label.className = "media-preview-label";
          label.textContent = `${media.content_type.startsWith("video/") ? "🎬" : "🖼️"} ${media.original_filename}`;
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "media-preview-remove";
          remove.textContent = "×";
          remove.setAttribute("aria-label", `Fjern ${media.original_filename}`);
          remove.addEventListener("click", () => {
            if ([...pendingMessages.values()].some((pending) => pending.channelId === activeChannelId)) return;
            pendingMedia = pendingMedia.filter((candidate) => candidate.id !== media.id);
            renderMediaPreviews();
            setUploadStatus(`${media.original_filename} er fjerna.`);
            window.setTimeout(() => {
              if (uploadStatus.textContent === `${media.original_filename} er fjerna.`) setUploadStatus("");
            }, 2_000);
            bodyInput.focus({ preventScroll: true });
          });
          item.append(label, remove);
          return item;
        }));
        syncComposerState();
      }

      function setUploadStatus(message: string, kind: string = "progress"): void {
        if (activeChannelId) {
          const state = channelUploads.get(activeChannelId) ?? { count: 0, status: "", kind: "progress" };
          state.status = message;
          state.kind = kind;
          channelUploads.set(activeChannelId, state);
        }
        uploadStatus.textContent = message;
        uploadStatus.dataset.kind = kind;
        uploadStatus.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
        syncComposerState();
      }

      async function uploadFailureMessage(response: UploadResponse, filename: string): Promise<string> {
        let detail = "";
        try { detail = (await response.text()).trim(); } catch (_) {}
        const trace = response.headers.get("cf-ray") || response.headers.get("x-request-id");
        const reason = detail && !detail.startsWith("<") ? `: ${serverMessage(detail).replace(/\.$/u, "")}` : "";
        const reference = trace ? ` Referanse: ${trace}.` : "";
        return `Opplasting av ${filename} feila (HTTP ${response.status})${reason}.${reference}`;
      }

      function postMedia(url: string, form: FormData, filename: string, setStatus: (message: string, kind?: string) => void = setUploadStatus): Promise<UploadResponse> {
        return new Promise((resolve, reject) => {
          const request = new XMLHttpRequest();
          request.open("POST", url);
          request.withCredentials = true;
          request.setRequestHeader("accept", "application/json");
          request.upload.addEventListener("progress", (event) => {
            const progress = event.lengthComputable ? ` ${Math.min(100, Math.round(event.loaded * 100 / event.total))} %` : "";
            setStatus(`Lastar opp ${filename}${progress} …`);
          });
          request.upload.addEventListener("load", () => {
            setStatus(`Opplasting av ${filename} er ferdig. Behandlar fila …`);
          });
          request.addEventListener("load", () => resolve({
            status: request.status,
            ok: request.status >= 200 && request.status < 300,
            headers: { get: (name: string) => request.getResponseHeader(name) },
            text: async () => request.responseText,
            json: async () => JSON.parse(request.responseText)
          }));
          request.addEventListener("error", () => reject(new Error("Nettverkssambandet vart brote")));
          request.addEventListener("abort", () => reject(new Error("Opplastinga vart avbroten")));
          request.send(form);
        });
      }

      async function postMediaFile(channelId: string, file: File, filename: string, setStatus: (message: string, kind?: string) => void): Promise<UploadResponse> {
        const owner = currentParticipantId, generation = accountGeneration;
        const admitted = () => owner === currentParticipantId && generation === accountGeneration;
        const check = () => { if (!admitted()) throw new Error("Kontoen vart endra. Opplastinga blir ikkje teken vidare."); };
        const progress = (message: string, kind?: string) => { if (admitted()) setStatus(message, kind); };
        const participant = new URL(window.location.href).searchParams.get("participant");
        const authQuery = participant ? `?participant=${encodeURIComponent(participant)}` : "";
        const chunked = await uploadMediaChunks(file,channelId,{authQuery,admitted,refresh:async()=>{check();const result=await sessionController.refresh(true);check();return result;},progress});
        check();
        if (chunked) return chunked;
        if (!file.size || file.size > 35*1024*1024) throw new Error("Store vedlegg er ikkje aktiverte på denne serveren enno.");
        const form = new FormData();
        form.append("file",file,filename);
        const url = `/api/v1/channels/${channelId}/media${authQuery}`;
        let response = await postMedia(url,form,filename,progress);
        check();
        if (response.status===401 && await sessionController.refresh(true)) { check(); response=await postMedia(url,form,filename,progress); }
        check();
        return response;
      }

      async function uploadMediaFiles(files: Iterable<File>): Promise<void> {
        const owner = currentParticipantId, generation = accountGeneration;
        const admitted = () => owner === currentParticipantId && generation === accountGeneration;
        const channelId = activeChannelId;
        if (!channelId) return;
        const state = channelUploads.get(channelId) ?? { count: 0, status: "", kind: "progress" };
        channelUploads.set(channelId, state);
        const updateStatus = (message: string, kind = "progress") => {
          if (!admitted()) return;
          state.status = message;
          state.kind = kind;
          if (activeChannelId === channelId) setUploadStatus(message, kind);
        };
        state.count += 1;
        setConnected(connectionSupervisor.snapshot().connected, "Tilkopla");
        try {
        for (const file of files) {
          if (!admitted()) return;
          const form = new FormData();
          form.append("file", file, file.name || "clipboard-image.png");
          const filename = file.name || "bilete";
          updateStatus(`Gjer klar ${filename} (${(file.size / 1024 / 1024).toFixed(1)} MiB) …`);
          let response;
          try {
            response = await postMediaFile(channelId, file, filename, updateStatus);
          } catch (error) {
            if (!admitted()) return;
            reportClientEvent("upload_failed");
            const online = navigator.onLine ? "Nettlesaren fekk ikkje noko HTTP-svar frå tenesta" : "Eininga er fråkopla nettet";
            updateStatus(`Opplasting av ${file.name || "fila"} feila: ${online}. ${error instanceof Error ? error.message : "Ukjend nettverksfeil"}.`, "error");
            continue;
          }
          if (response.status === 401) {
            reportClientEvent("upload_failed");
            updateStatus("Opplasting feila (HTTP 401): Økta kunne ikkje fornyast. Logg inn på nytt.", "error");
            continue;
          }
          if (!response.ok) { reportClientEvent("upload_failed"); updateStatus(await uploadFailureMessage(response, file.name || "fila"), "error"); continue; }
          let media: MediaObject | null;
          try { media = mediaFromUpload(await response.json()); } catch { media = null; }
          if (!admitted()) return;
          if (media === null) { reportClientEvent("upload_failed"); updateStatus("Opplastinga var ferdig, men tenesta svarte med ugyldige mediedata. Prøv igjen.", "error"); continue; }
          pendingMedia.push({ ...media, channel_id: channelId });
          renderMediaPreviews();
          reportClientEvent("upload_succeeded");
          updateStatus(`${file.name || "Fila"} er behandla og klar til å sendast.`, "success");
        }
        } finally {
          state.count = Math.max(0, state.count - 1);
          if (admitted()) { setConnected(connectionSupervisor.snapshot().connected, "Tilkopla"); refreshDevelopmentPreview(); }
        }
      }

      function threadComposerState(rootId = activeThreadRootId) {
        if (!rootId) return null;
        if (!threadComposerStates.has(rootId)) {
          threadComposerStates.set(rootId, { draft: "", media: [], status: "", statusKind: "progress", hasFocus: false, composing: false, uploadCount: 0 });
        }
        return threadComposerStates.get(rootId);
      }

      function hasPendingThreadReply(rootId = activeThreadRootId) {
        return [...pendingThreadReplies.values()].some((pending) => pending.rootId === rootId)
          || [...uncertainThreadReplies.values()].some((pending) => pending.rootId === rootId);
      }

      function resizeThreadComposer() {
        const styles = window.getComputedStyle(threadBody);
        const minimum = Number.parseFloat(styles.minHeight);
        const maximum = Number.parseFloat(styles.maxHeight);
        threadBody.style.height = "auto";
        const height = threadBody.value.length === 0 ? minimum : Math.min(threadBody.scrollHeight, maximum);
        threadBody.style.height = `${height}px`;
        threadBody.style.overflowY = threadBody.value.length > 0 && threadBody.scrollHeight > maximum ? "auto" : "hidden";
      }

      function syncThreadComposer() {
        const state = threadComposerState();
        if (!state) return;
        if (developmentPreviewActive) { refreshDevelopmentPreview(); return; }
        if (threadBody.value !== state.draft) threadBody.value = state.draft;
        threadBody.readOnly = composerController.threadReadOnly;
        const expanded = state.hasFocus || state.draft.length > 0 || state.media.length > 0 || state.status.length > 0 || state.uploadCount > 0 || threadEmojiPicker.open;
        threadForm.classList.toggle("is-expanded", expanded);
        threadComposerTools.hidden = !state.hasFocus;
        const connection = connectionSupervisor.snapshot();
        const writable = Boolean(activeThreadRootId && activeChannelId && connection.subscribedChannelId === activeChannelId && connection.connected);
        threadBody.disabled = !writable;
        threadAttachMediaButton.disabled = !writable || state.uploadCount > 0;
        threadSendButton.disabled = !writable || state.uploadCount > 0 || hasPendingThreadReply();
        threadEmojiPicker.setAttribute("aria-disabled", String(!writable || state.uploadCount > 0));
        resizeThreadComposer();
        refreshDevelopmentPreview();
      }

      function setThreadUploadStatus(message: string, kind: string = "progress", rootId: string | null = activeThreadRootId): void {
        const state = threadComposerState(rootId);
        if (!state) return;
        state.status = message;
        state.statusKind = kind;
        if (rootId === activeThreadRootId) {
          threadUploadStatus.textContent = message;
          threadUploadStatus.dataset.kind = kind;
          threadUploadStatus.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
          syncThreadComposer();
        }
      }

      function renderThreadMediaPreviews() {
        const state = threadComposerState();
        if (!state) return;
        threadMediaPreviews.replaceChildren(...state.media.map((media) => {
          const item = document.createElement("span");
          item.className = "media-preview";
          const label = document.createElement("span");
          label.className = "media-preview-label";
          label.textContent = `${media.content_type.startsWith("video/") ? "🎬" : "🖼️"} ${media.original_filename}`;
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "media-preview-remove";
          remove.textContent = "×";
          remove.setAttribute("aria-label", `Fjern ${media.original_filename}`);
          remove.addEventListener("click", () => {
            if (state.uploadCount > 0 || hasPendingThreadReply()) return;
            state.media = state.media.filter((candidate) => candidate.id !== media.id);
            setThreadUploadStatus(`${media.original_filename} er fjerna.`);
            renderThreadMediaPreviews();
            threadBody.focus({ preventScroll: true });
          });
          item.append(label, remove);
          return item;
        }));
        syncThreadComposer();
      }

      async function uploadThreadMediaFiles(files: Iterable<File>): Promise<void> {
        const owner = currentParticipantId, generation = accountGeneration;
        const admitted = () => owner === currentParticipantId && generation === accountGeneration;
        const channelId = activeChannelId;
        const rootId = activeThreadRootId;
        const state = threadComposerState(rootId);
        if (!channelId || !rootId || !state) return;
        for (const file of files) {
          if (!admitted()) return;
          state.uploadCount += 1;
          syncThreadComposer();
          const form = new FormData();
          form.append("file", file, file.name || "clipboard-image.png");
          const filename = file.name || "bilete";
          setThreadUploadStatus(`Gjer klar ${filename} …`, "progress", rootId);
          try {
            let response = await postMediaFile(channelId, file, filename, (message, kind) => { if (admitted()) setThreadUploadStatus(message, kind, rootId); });
            if (response.status === 401) throw new Error("Økta kunne ikkje fornyast. Logg inn på nytt.");
            if (!response.ok) throw new Error(await uploadFailureMessage(response, filename));
            const media = mediaFromUpload(await response.json());
            if (!admitted()) return;
            if (media === null) throw new Error("Serveren svarte med ugyldige mediedata.");
            // The upload belongs to the channel and root that were active when it started.
            state.media.push({ ...media, channel_id: channelId, parent_message_id: rootId });
            reportClientEvent("upload_succeeded");
            setThreadUploadStatus(`${filename} er behandla og klar til å sendast.`, "success", rootId);
          } catch (error) {
            if (!admitted()) return;
            reportClientEvent("upload_failed");
            setThreadUploadStatus(`Opplasting av ${filename} feila: ${error instanceof Error ? error.message : "Ukjend feil"}`, "error", rootId);
          } finally {
            state.uploadCount = Math.max(0, state.uploadCount - 1);
            if (admitted() && rootId === activeThreadRootId) renderThreadMediaPreviews();
          }
        }
      }

      attachMediaButton.addEventListener("click", () => {
        if (!attachMediaButton.disabled) mediaInput.click();
      });
      mediaInput.addEventListener("change", () => {
        uploadMediaFiles(mediaInput.files ? [...mediaInput.files] : []);
        mediaInput.value = "";
        bodyInput.focus();
      });
      bodyInput.addEventListener("paste", (event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/") || file.type.startsWith("video/"));
        if (files.length) { event.preventDefault(); uploadMediaFiles(files); }
      });
      threadAttachMediaButton.addEventListener("click", () => {
        if (!threadAttachMediaButton.disabled) threadMediaInput.click();
      });
      threadMediaInput.addEventListener("change", () => {
        uploadThreadMediaFiles(threadMediaInput.files ? [...threadMediaInput.files] : []);
        threadMediaInput.value = "";
        threadBody.focus({ preventScroll: true });
      });
      threadBody.addEventListener("paste", (event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/") || file.type.startsWith("video/"));
        if (files.length) { event.preventDefault(); uploadThreadMediaFiles(files); }
      });
      requireElement("#media-lightbox-close", HTMLButtonElement).addEventListener("click", () => mediaLightbox.close());
      requireElement("#thread-close", HTMLButtonElement).addEventListener("click", () => threadPanel.close());
      function closeThreadState(): void {
        pendingThreadRevealMessageId = null;
        if (!activeThreadRootId) return;
        const previousView = viewHistory.getSnapshot().target;
        if (previousView?.kind === "conversation" && previousView.channelId === activeChannelId && previousView.threadId === activeThreadRootId)
          rememberView({ kind: "conversation", channelId: activeChannelId! });
        persistThreadDraft();
        threadScopeGeneration += 1;
        activeThreadRootId = null;
        developmentThreadLoad = null;
        threadEmojiPicker.open = false;
        refreshDevelopmentPreview();
      }
      threadPanel.addEventListener("close", closeThreadState);
      circleChannelClose.addEventListener("click", () => circleChannelDialog.close());
      circleAdminClose.addEventListener("click", () => circleAdminDialog.close());
      createCircleDialogClose.addEventListener("click", () => createCircleDialog.close());
      circleInviteClose.addEventListener("click", () => circleInviteDialog.close());
      circleAdminDialog.addEventListener("close", () => {
        if (bottomCirclePanel.open) circleToolSettings.focus({ preventScroll: true });
      });
      createCircleDialog.addEventListener("close", () => {
        const trigger = createCircleDialog.dataset.returnFocus;
        createCircleDialog.dataset.returnFocus = "";
        if (trigger === "mobile") mobileConversationsShortcut.focus({ preventScroll: true });
        else createCircleFromDrawer.focus({ preventScroll: true });
      });
      circleInviteDialog.addEventListener("close", () => {
        if (window.matchMedia("(max-width: 640px)").matches) {
          mobileConversationsShortcut.focus({ preventScroll: true });
          return;
        }
        const circleId = circleInviteDialog.dataset.circleId;
        if (!circleId) return;
        const trigger = conversationList.querySelector<HTMLElement>(`[data-circle-menu-id="${CSS.escape(circleId)}"] summary`);
        trigger?.focus({ preventScroll: true });
      });
      circleInviteSearch.addEventListener("input", renderCircleInviteUsers);
      circleEnrollmentForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const circleId = circleInviteDialog.dataset.circleId;
        if (!circleId || !circleEnrollmentForm.reportValidity()) return;
        createCircleEnrollment.disabled = true;
        circleInviteLink.value = "";
        circleInviteLinkActions.hidden = true;
        circleInviteStatus.textContent = "Sender registreringsinvitasjon …";
        try {
          const invitation = await enrollmentApi.create(circleId, {
            email: circleEnrollmentEmail.value.trim(),
            displayName: circleEnrollmentName.value.trim() || undefined
          });
          circleInviteLink.value = invitation.url;
          circleInviteLinkActions.hidden = false;
          circleInviteStatus.textContent = `Invitasjonen er sendt på e-post. Du kan òg kopiere eller dele lenkja; ho er gyldig til ${new Intl.DateTimeFormat(["nn-NO", "nb-NO"], { dateStyle: "medium", timeStyle: "short" }).format(new Date(invitation.expiresAt))}.`;
        } catch (error) {
          if (isEnrollmentNotConfigured(error)) {
            circleEnrollmentForm.hidden = true;
            circleInviteStatus.textContent = "Registrering av nye brukarar er ikkje tilgjengeleg enno. Du kan framleis dele ei vanleg kretslenkje.";
          } else {
            circleInviteStatus.textContent = error instanceof Error ? error.message : "Kunne ikkje lage registreringslenkja.";
          }
        } finally {
          createCircleEnrollment.disabled = false;
        }
      });
      createCircleShareLink.addEventListener("click", () => {
        const circleId = circleInviteDialog.dataset.circleId;
        if (!circleId) return;
        createCircleShareLink.disabled = true;
        circleInviteStatus.textContent = "Lagar ei trygg invitasjonslenkje …";
        const requestId = sendCommand("create_invitation", { target: { type: "circle", circle_id: circleId } });
        if (requestId) pendingCircleShareInvitations.set(requestId, circleId);
        else {
          createCircleShareLink.disabled = false;
          circleInviteStatus.textContent = "Sprøyt er ikkje tilkopla. Vent litt og prøv igjen.";
        }
      });
      copyCircleInviteLink.addEventListener("click", async () => {
        await copyCircleInvitationLink();
      });
      shareCircleInviteLink.addEventListener("click", async () => {
        const circle = knownCircles.get(circleInviteDialog.dataset.circleId || "");
        if (!circleInviteLink.value) return;
        if (!navigator.share) {
          await copyCircleInvitationLink();
          return;
        }
        shareCircleInviteLink.disabled = true;
        try {
          await navigator.share({ title: `Invitasjon til ${circle?.name || "Sprøyt"}`, text: `Bli med i ${circle?.name || "vennekretsen"} på Sprøyt`, url: circleInviteLink.value });
          circleInviteStatus.textContent = "Invitasjonslenkja er delt.";
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
          circleInviteStatus.textContent = "Kunne ikkje opne deling. Du kan kopiere lenkja i staden.";
        } finally {
          shareCircleInviteLink.disabled = false;
        }
      });

      async function copyCircleInvitationLink(): Promise<void> {
        if (!circleInviteLink.value) return;
        copyCircleInviteLink.disabled = true;
        try {
          await navigator.clipboard.writeText(circleInviteLink.value);
          circleInviteStatus.textContent = "Invitasjonslenkja er kopiert.";
        } catch (_) {
          circleInviteLink.focus();
          circleInviteLink.select();
          circleInviteStatus.textContent = "Merk og kopier lenkja manuelt.";
        } finally {
          copyCircleInviteLink.disabled = false;
        }
      }
      requireElement("#direct-message-close", HTMLButtonElement).addEventListener("click", () => directMessageDialog.close());
      channelPeopleButton.addEventListener("click", () => openChannelDetails(false));
      connectionStatusToggle.addEventListener("click", () => {
        connectionStatusToggle.setAttribute("aria-expanded", String(connectionStatusToggle.getAttribute("aria-expanded") !== "true"));
      });
      document.addEventListener("pointerdown", (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.closest(".connection-status")) connectionStatusToggle.setAttribute("aria-expanded", "false");
        if (threadPanel.open && !threadEmojiPicker.contains(target)) threadEmojiPicker.open = false;
      });
      function clearGrafanaIntegrationSecret(): void {
        grafanaCredential.value = "";
        grafanaWebhookUrl.value = "";
        channelGrafanaSecret.hidden = true;
        channelGrafanaStatus.textContent = "";
        createGrafanaIntegrationButton.disabled = false;
      }
      async function copyGrafanaValue(control: HTMLInputElement | HTMLTextAreaElement, label: string): Promise<void> {
        if (!control.value) return;
        try {
          await navigator.clipboard.writeText(control.value);
          channelGrafanaStatus.textContent = `${label} er kopiert.`;
        } catch (_) {
          control.focus();
          control.select();
          channelGrafanaStatus.textContent = `Merk og kopier ${label.toLocaleLowerCase()} manuelt.`;
        }
      }
      createGrafanaIntegrationButton.addEventListener("click", async () => {
        const channelId = channelDetailsDialog.dataset.channelId;
        if (!channelId) return;
        createGrafanaIntegrationButton.disabled = true;
        channelGrafanaStatus.textContent = "Lagar Grafana-nøkkel …";
        try {
          const created = await integrationsApi.createGrafana(channelId);
          grafanaWebhookUrl.value = `${window.location.origin}/api/v1/integrations/grafana/alerts`;
          grafanaCredential.value = created.credential;
          channelGrafanaSecret.hidden = false;
          const expires = new Date(created.credentialExpiresAt).toLocaleDateString(["nn-NO", "nb-NO"], { dateStyle: "long" });
          channelGrafanaStatus.textContent = `Nøkkelen er klar og gjeld til ${expires}. Kopier tokenet no; det blir ikkje vist igjen.`;
          grafanaCredential.focus();
          grafanaCredential.select();
        } catch (error) {
          createGrafanaIntegrationButton.disabled = false;
          channelGrafanaStatus.textContent = `Kunne ikkje lage Grafana-nøkkel: ${errorMessage(error)}`;
        }
      });
      copyGrafanaUrlButton.addEventListener("click", () => void copyGrafanaValue(grafanaWebhookUrl, "Webhook-adressa"));
      copyGrafanaCredentialButton.addEventListener("click", () => void copyGrafanaValue(grafanaCredential, "Tokenet"));
      channelDetailsClose.addEventListener("click", () => channelDetailsDialog.close());
      channelDetailsDialog.addEventListener("close", clearGrafanaIntegrationSecret);
      channelMemberSearch.addEventListener("input", () => {
        const channelId = channelDetailsDialog.dataset.channelId;
        if (channelId) renderChannelMembers(channelId);
      });
      channelDescriptionForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const channelId = channelDetailsDialog.dataset.channelId;
        if (!channelId) return;
        channelDescriptionStatus.textContent = "Lagrar …";
        sendCommand("update_channel_description", {
          channel_id: channelId,
          description: channelDescriptionInput.value
        });
      });
      circleChannelDialog.addEventListener("close", () => {
        const circleId = circleChannelDialog.dataset.returnCircleId;
        circleChannelDialog.dataset.returnCircleId = "";
        managedCircleId = null;
        if (window.matchMedia("(max-width: 640px)").matches) {
          mobileConversationsShortcut.focus({ preventScroll: true });
          return;
        }
        if (circleId) conversationList.querySelector<HTMLElement>(`[data-circle-menu-id="${CSS.escape(circleId)}"] summary`)?.focus({ preventScroll: true });
      });
      circleChannelCreate.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = managedChannelName.value.trim();
        if (!managedCircleId || !name) return;
        const kind = managedChannelKind.value;
        if (kind !== "public" && kind !== "local" && kind !== "private") return;
        if (pendingManagedChannelRequestId) return;
        const requestId = sendCommand("create_channel", {
          slug: scopedCircleChannelSlug(managedCircleId, name),
          name,
          kind,
          circle_id: managedCircleId
        });
        if (!requestId) {
          circleChannelCreateStatus.textContent = "Sprøyt er ikkje tilkopla. Prøv igjen om litt.";
          return;
        }
        pendingManagedChannelRequestId = requestId;
        createManagedChannel.disabled = true;
        circleChannelCreateStatus.textContent = "Lagar kanalen …";
      });
      leaveCircleButton.addEventListener("click", () => {
        if (!managedCircleId) return;
        const circle = knownCircles.get(managedCircleId);
        if (!circle || circle.role === "owner") return;
        if (!window.confirm(`Vil du forlate vennekretsen ${circle.name}? Du mistar tilgang til alle kanalane i kretsen.`)) return;
        sendCommand("leave_circle", { circle_id: circle.id });
      });
      async function submitThreadMessage(): Promise<void> {
        const rootId = activeThreadRootId;
        const channelId = activeChannelId;
        const state = threadComposerState(rootId);
        const draft = state?.draft.trim() ?? "";
        const media = state?.media || [];
        try {
          if (imagePrompt(draft) !== null) {
            if (!rootId || !channelId || !state || state.uploadCount > 0 || !connectionSupervisor.snapshot().connected) return;
            if (await imageGeneration.submit(draft, channelId, media, rootId) && state.draft.trim() === draft) {
              state.draft = "";
              navigation.persistThreadDraft(channelId, rootId, "");
              if (activeThreadRootId === rootId && activeChannelId === channelId) syncThreadComposer();
            }
            return;
          }
        } catch (error) { setThreadUploadStatus(error instanceof Error ? error.message : "Kunne ikkje leggje biletet i kø.", "error", rootId); return; }
        const scopeGeneration = threadScopeGeneration;
        const mediaTokens = media.map((item) => `[[media:${item.id}|${item.content_type}|${encodeURIComponent(item.original_filename)}]]`).join("\n");
        const body = [draft, mediaTokens].filter(Boolean).join("\n");
        if (!body || !rootId || !channelId || !state || state.uploadCount > 0) return;
        composerController.threadReadOnly = true;
        syncThreadComposer();
        const outcome = await persistThenSend({ channelId, parentMessageId: rootId, body, draft, media });
        const stillActive = threadScopeGeneration === scopeGeneration && activeChannelId === channelId && activeThreadRootId === rootId;
        if (!outcome) { if (stillActive) { composerController.threadReadOnly = false; syncThreadComposer(); } return; }
        if (!outcome.dispatched) {
          if (outcome.durable) {
            // A definitely queued entry must not restore its draft: replaying
            // the same durable id after subscribe would otherwise duplicate a
            // message the user sends again. It stays out of pending maps until
            // replay actually dispatches it, so this composer remains usable.
            state.draft = "";
            state.media = [];
            clearThreadDraft(rootId, channelId);
            if (stillActive) { composerController.threadReadOnly = false; renderThreadMediaPreviews(); syncThreadComposer(); }
            setConnected(connectionSupervisor.snapshot().connected, "Svaret er lagra og blir sendt når samtalen er klar.");
            return;
          }
          if (stillActive) { composerController.threadReadOnly = false; syncThreadComposer(); }
          setConnected(connectionSupervisor.snapshot().connected, "Svaret vart ikkje sendt; prøv igjen.");
          return;
        }
        pendingThreadReplies.set(outcome.requestId, { rootId, channelId, body, draft, mediaIds: media.map((item) => item.id) });
        state.draft = "";
        if (stillActive) { composerController.threadReadOnly = true; syncThreadComposer(); }
      }
      threadForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitThreadMessage();
      });
      threadForm.addEventListener("focusin", () => {
        const state = threadComposerState();
        if (state) state.hasFocus = true;
        syncThreadComposer();
      });
      threadForm.addEventListener("focusout", () => window.setTimeout(() => {
        if (threadForm.contains(document.activeElement)) return;
        const state = threadComposerState();
        if (state) state.hasFocus = false;
        threadEmojiPicker.open = false;
        syncThreadComposer();
      }, 0));
      threadBody.addEventListener("input", () => {
        const state = threadComposerState();
        if (state) {
          state.draft = threadBody.value;
          persistThreadDraft();
        }
        syncThreadComposer();
      });
      threadBody.addEventListener("compositionstart", () => { const state = threadComposerState(); if (state) state.composing = true; });
      threadBody.addEventListener("compositionend", () => { const state = threadComposerState(); if (state) { state.composing = false; state.draft = threadBody.value; persistThreadDraft(); } syncThreadComposer(); });
      threadBody.addEventListener("keydown", (event) => {
        const state = threadComposerState();
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !state?.composing && usesDesktopComposerKeys.matches) {
          event.preventDefault();
          threadForm.requestSubmit();
        }
      });
      mediaLightbox.addEventListener("click", (event) => {
        if (event.target === mediaLightbox) mediaLightbox.close();
      });
      mediaLightbox.addEventListener("close", () => {
        mediaLightboxImage.removeAttribute("src");
      });

      function mentionHandle(user: UserProfile): string {
        return user.handle || "";
      }

      function profileIdentity(user: UserProfile): string {
        return user.handle ? `${user.display_name} · @${user.handle}` : user.display_name;
      }

      function closeMentionSuggestions() {
        activeMention = null;
        mentionMatches = [];
        selectedMentionIndex = 0;
        mentionSuggestions.hidden = true;
        bodyInput.setAttribute("aria-expanded", "false");
        bodyInput.removeAttribute("aria-activedescendant");
        syncComposerState();
      }

      function mentionCandidates() {
        const channel = knownChannels.find((item) => item.id === activeChannelId);
        if (channel?.is_direct) {
          const memberIds = new Set((knownChannelUsers.get(channel.id) || []).map((user) => user.id));
          return memberIds.size > 0 ? knownUsers.filter((user) => !memberIds.has(user.id)) : knownUsers;
        }
        return channel?.circle_id ? (knownCircleUsers.get(channel.circle_id) || []) : knownUsers;
      }

      function selectMention(index: number): void {
        const user = mentionMatches[index];
        if (!user || !activeMention) return;
        const channel = knownChannels.find((item) => item.id === activeChannelId);
        const memberIds = new Set((channel && knownChannelUsers.get(channel.id) || []).map((member) => member.id));
        if (channel?.is_direct && user.id !== currentParticipantId && !memberIds.has(user.id)) {
          if (window.confirm(`Start ei ny gruppesamtale med ${user.display_name}? Den gamle direkte samtalen held fram privat.`)) {
            sendCommand("expand_direct_channel", { channel_id: channel.id, user_id: user.id });
          }
          closeMentionSuggestions();
          bodyInput.focus();
          return;
        }
        const replacement = `@${mentionHandle(user)} `;
        bodyInput.setRangeText(replacement, activeMention.start, activeMention.end, "end");
        channelComposer.draft = bodyInput.value;
        persistActiveDraft();
        closeMentionSuggestions();
        bodyInput.focus();
      }

      function renderMentionSuggestions() {
        mentionSuggestions.replaceChildren(...mentionMatches.map((user, index) => {
          const button = document.createElement("button");
          button.type = "button";
          button.id = `mention-option-${user.id}`;
          button.setAttribute("role", "option");
          button.setAttribute("aria-selected", String(index === selectedMentionIndex));
          const name = document.createElement("span");
          name.textContent = user.display_name;
          const handle = document.createElement("small");
          handle.textContent = `@${mentionHandle(user)}`;
          button.append(name, handle);
          button.addEventListener("pointerdown", (event) => event.preventDefault());
          button.addEventListener("click", () => selectMention(index));
          return button;
        }));
        mentionSuggestions.hidden = mentionMatches.length === 0;
        bodyInput.setAttribute("aria-expanded", String(mentionMatches.length > 0));
        if (mentionMatches.length > 0) {
          const selected = mentionMatches[selectedMentionIndex];
          if (selected) bodyInput.setAttribute("aria-activedescendant", `mention-option-${selected.id}`);
        } else {
          bodyInput.removeAttribute("aria-activedescendant");
        }
        syncComposerState();
      }

      function updateMentionSuggestions() {
        const caret = bodyInput.selectionStart;
        if (caret === null || bodyInput.selectionEnd !== caret) {
          closeMentionSuggestions();
          return;
        }
        const match = channelComposer.draft.slice(0, caret).match(/(?:^|\s)@([\p{L}\p{N}_.-]*)$/u);
        if (!match) {
          closeMentionSuggestions();
          return;
        }
        const query = match[1]?.toLocaleLowerCase();
        if (query === undefined) return;
        activeMention = { start: caret - query.length - 1, end: caret };
        mentionMatches = mentionCandidates()
          .filter((user) => user.handle !== null && mentionHandle(user).startsWith(query))
          .sort((left, right) => left.display_name.localeCompare(right.display_name));
        selectedMentionIndex = Math.min(selectedMentionIndex, Math.max(0, mentionMatches.length - 1));
        renderMentionSuggestions();
      }

      bodyInput.addEventListener("input", () => {
        channelComposer.draft = bodyInput.value;
        persistActiveDraft();
        updateMentionSuggestions();
        syncComposerState();
      });
      bodyInput.addEventListener("click", updateMentionSuggestions);
      sendForm.addEventListener("focusin", () => { composerHasFocus = true; syncComposerState(); });
      sendForm.addEventListener("focusout", closeComposerToolsAfterFocusLeaves);
      document.addEventListener("pointerdown", (event) => {
        if (event.target instanceof Node && sendForm.contains(event.target)) return;
        composerHasFocus = false;
        messageEmojiPicker.open = false;
        closeMentionSuggestions();
        syncComposerState();
      });
      bodyInput.addEventListener("compositionstart", () => { composerComposing = true; syncComposerState(); });
      bodyInput.addEventListener("compositionend", () => { composerComposing = false; channelComposer.draft = bodyInput.value; persistActiveDraft(); updateMentionSuggestions(); syncComposerState(); });
      bodyInput.addEventListener("keydown", (event) => {
        if (!mentionSuggestions.hidden && mentionMatches.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          const direction = event.key === "ArrowDown" ? 1 : -1;
          selectedMentionIndex = (selectedMentionIndex + direction + mentionMatches.length) % mentionMatches.length;
          renderMentionSuggestions();
        } else if (!mentionSuggestions.hidden && mentionMatches.length > 0 && (event.key === "Enter" || event.key === "Tab")) {
          event.preventDefault();
          selectMention(selectedMentionIndex);
        } else if (!mentionSuggestions.hidden && mentionMatches.length > 0 && event.key === "Escape") {
          event.preventDefault();
          closeMentionSuggestions();
        } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !composerComposing && usesDesktopComposerKeys.matches) {
          event.preventDefault();
          sendForm.requestSubmit();
        }
      });

      connectForm.addEventListener("submit", (event) => {
        event.preventDefault();
        connectionSupervisor.start();
      });

      async function submitChannelMessage(): Promise<void> {
        if (activeChannelId && (channelUploads.get(activeChannelId)?.count ?? 0) > 0) return;
        const draft = channelComposer.draft.trim();
        try {
          if (imagePrompt(draft) !== null) {
            if (!activeChannelId || !connectionSupervisor.snapshot().connected) { setUploadStatus("Kople til før du lagar eit bilete.", "error"); return; }
            const channel = activeChannelId;
            if (await imageGeneration.submit(draft, channel, activeChannelMedia()) && activeChannelId === channel && channelComposer.draft.trim() === draft) {
              channelComposer.draft = ""; persistActiveDraft(); syncComposerState();
            }
            return;
          }
        } catch (error) { setUploadStatus(error instanceof Error ? error.message : "Kunne ikkje leggje biletet i kø.", "error"); return; }
        const channelMedia = pendingMedia.filter((media) => media.channel_id === activeChannelId);
        const mediaTokens = channelMedia.map((media) => `[[media:${media.id}|${media.content_type}|${encodeURIComponent(media.original_filename)}]]`).join("\n");
        const body = [draft, mediaTokens].filter(Boolean).join("\n");
        if (!connectionSupervisor.snapshot().connected || !activeChannelId || body.length === 0) {
          return;
        }
        if (connectionSupervisor.snapshot().subscribedChannelId !== activeChannelId) return;
        const channelId = activeChannelId;
        const scopeGeneration = composerScopeGeneration;
        channelComposer.readOnly = true;
        syncComposerState();
        const outcome = await persistThenSend({ channelId, parentMessageId: null, body, draft, media: channelMedia });
        const stillActive = composerScopeGeneration === scopeGeneration && activeChannelId === channelId;
        if (!outcome) { if (stillActive) { channelComposer.readOnly = false; syncComposerState(); } return; }
        if (!outcome.dispatched) {
          if (outcome.durable) {
            // Queue without a pending-map lock. The durable replay owns this
            // id; putting the same draft back would let a new submit duplicate
            // it before the connection returns.
            navigation.persistChannelDraft(channelId, "");
            if (stillActive) {
              channelComposer.draft = "";
              pendingMedia = pendingMedia.filter((media) => !channelMedia.some((queued) => queued.id === media.id));
              closeMentionSuggestions();
              renderMediaPreviews();
              channelComposer.readOnly = false;
              syncComposerState();
            }
            setConnected(connectionSupervisor.snapshot().connected, "Meldinga er lagra og blir sendt når samtalen er klar.");
            return;
          }
          if (stillActive) { channelComposer.readOnly = false; syncComposerState(); }
          setConnected(connectionSupervisor.snapshot().connected, "Meldinga vart ikkje sendt; prøv igjen.");
          return;
        }
        pendingMessages.set(outcome.requestId, { body, draft, mediaIds: channelMedia.map((media) => media.id), channelId });
        if (stillActive) {
          channelComposer.draft = "";
          persistActiveDraft();
          closeMentionSuggestions();
          channelComposer.readOnly = true;
          syncComposerState();
          setConnected(true, "Sender meldinga …");
        }
      }
      sendForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitChannelMessage();
      });

      function insertEmoji(input: HTMLInputElement | HTMLTextAreaElement, emoji: string): void {
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        input.setRangeText(emoji, start, end, "end");
        if (input === bodyInput) { channelComposer.draft = bodyInput.value; persistActiveDraft(); syncComposerState(); }
        if (input === threadBody) { const state = threadComposerState(); if (state) { state.draft = threadBody.value; persistThreadDraft(); } syncThreadComposer(); }
        input.focus();
      }

      requireElements("#message-emoji-options [data-emoji]", HTMLButtonElement).forEach((button) => {
        button.addEventListener("click", () => {
          const emoji = button.dataset.emoji;
          if (!emoji) return;
          insertEmoji(bodyInput, emoji);
          messageEmojiPicker.open = false;
        });
      });
      requireElements("#thread-emoji-options [data-emoji]", HTMLButtonElement).forEach((button) => {
        button.addEventListener("click", () => {
          const emoji = button.dataset.emoji;
          if (!emoji) return;
          insertEmoji(threadBody, emoji);
          threadEmojiPicker.open = false;
          syncThreadComposer();
        });
      });
      requireElements("#status-emoji-options [data-emoji]", HTMLButtonElement).forEach((button) => {
        button.addEventListener("click", () => {
          const emoji = button.dataset.emoji;
          if (!emoji) return;
          statusEmoji.value = emoji;
          statusDraft.emoji = statusEmoji.value;
          statusDraft.text = statusText.value;
          statusDraft.dirty = true;
          requireElements("#status-emoji-options [data-emoji]", HTMLButtonElement).forEach((option) => {
            option.setAttribute("aria-pressed", String(option === button));
          });
          statusText.focus();
        });
      });
      [statusEmoji, statusText].forEach((input) => {
        input.addEventListener("input", () => {
          statusDraft.emoji = statusEmoji.value;
          statusDraft.text = statusText.value;
          statusDraft.dirty = true;
        });
      });
      requireElement("#save-status", HTMLButtonElement).addEventListener("click", () => {
        statusDraft.emoji = statusEmoji.value;
        statusDraft.text = statusText.value;
        statusDraft.dirty = true;
        sendCommand("set_status", { text: statusDraft.text, emoji: statusDraft.emoji, expires_at: null });
      });
      requireElement("#clear-status", HTMLButtonElement).addEventListener("click", () => {
        statusText.value = "";
        statusEmoji.value = "";
        statusDraft.text = "";
        statusDraft.emoji = "";
        statusDraft.dirty = true;
        sendCommand("set_status", { text: "", emoji: "", expires_at: null });
      });
      profileDisplayName.addEventListener("input", () => { profileDisplayNameDirty = true; });
      saveProfileDisplayName.addEventListener("click", () => {
        const displayName = profileDisplayName.value.trim();
        if (!displayName) {
          profileDisplayName.setCustomValidity("Visningsnamnet kan ikkje vere tomt.");
          profileDisplayName.reportValidity();
          return;
        }
        profileDisplayName.setCustomValidity("");
        profileNameNotice.textContent = "";
        const requestId = sendCommand("update_profile", { display_name: displayName });
        if (requestId) {
          pendingProfileUpdateRequestId = requestId;
          saveProfileDisplayName.disabled = true;
          saveProfileDisplayName.textContent = "Lagrar …";
        } else {
          profileNameNotice.textContent = "Ikkje tilkopla enno. Vent litt og prøv igjen.";
        }
      });

      function finishPendingProfileUpdate(message: string, requestId: string | undefined = pendingProfileUpdateRequestId ?? undefined): void {
        if (!requestId || pendingProfileUpdateRequestId !== requestId) return;
        pendingProfileUpdateRequestId = null;
        saveProfileDisplayName.disabled = false;
        saveProfileDisplayName.textContent = "Lagre namn";
        profileNameNotice.textContent = message;
      }

      function vapidKeyBytes(value: string): Uint8Array<ArrayBuffer> {
        const padding = "=".repeat((4 - value.length % 4) % 4);
        const raw = atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
        return Uint8Array.from(raw, (character) => character.charCodeAt(0));
      }

      let statusExpiryTimer: ReturnType<typeof setTimeout> | undefined;
      /** Clears a status when its time is up, also in a window that has been open since before. */
      function watchStatusExpiry(): void {
        clearTimeout(statusExpiryTimer);
        const next = nextStatusExpiry(knownUsers);
        // A longer timer would overflow and fire at once; look again after an hour instead.
        if (next !== null) statusExpiryTimer = setTimeout(() => {
          const before = knownUsers;
          knownUsers = withoutExpiredStatus(knownUsers);
          for (const known of [knownCircleUsers, knownChannelUsers]) {
            for (const [id, users] of known) known.set(id, withoutExpiredStatus(users));
          }
          if (knownUsers !== before) { refreshVisibleProfileStatuses(); renderConversationIdentity(); refreshDevelopmentPreview(); }
          watchStatusExpiry();
        }, Math.min(Math.max(next - Date.now(), 1000), 3_600_000));
      }

      function savePreviewProfile(type: "profile_updated" | "status_updated", send: () => string | null): Promise<void> {
        if ([...previewProfileRequests.values()].some(request => request.type === type)) {
          return Promise.reject(new Error("Ei lagring ventar framleis på svar. Vent litt og prøv igjen."));
        }
        const requestId = send();
        if (!requestId) return Promise.reject(new Error("Ikkje tilkopla enno. Vent litt og prøv igjen."));
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            previewProfileRequests.delete(requestId);
            reject(new Error("Lagringa vart ikkje stadfesta. Kontroller profilen og prøv igjen."));
          }, 20_000);
          previewProfileRequests.set(requestId, { type, resolve, reject, timer });
        });
      }

      function failPreviewInboxRequest(requestId: string | undefined, message: string): boolean {
        if (!requestId) return false;
        const request = previewInboxRequests.get(requestId);
        if (!request) return false;
        clearTimeout(request.timer);
        previewInboxRequests.delete(requestId);
        request.reject(new Error(message));
        return true;
      }

      function runPreviewInboxRequest(expected: PreviewInboxResponseType, send: () => string | null): Promise<void> {
        if ([...previewInboxRequests.values()].some(request => request.expected === expected)) {
          return Promise.reject(new Error("Førespurnaden ventar framleis på svar. Vent litt og prøv igjen."));
        }
        const requestId = send();
        if (!requestId) return Promise.reject(new Error("Ikkje tilkopla enno. Vent litt og prøv igjen."));
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            previewInboxRequests.delete(requestId);
            reject(new Error("Svaret vart ikkje stadfesta. Kontroller innboksen og prøv igjen."));
          }, 20_000);
          previewInboxRequests.set(requestId, { expected, resolve, reject, timer });
        });
      }

      async function browserPushSubscription(): Promise<PushSubscription | null> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const registration = await Promise.race([serviceWorkerReady, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Service worker er ikkje klar")), 5000);
          })]);
          if (!registration?.pushManager) throw new Error("Push er ikkje tilgjengeleg");
          return await registration.pushManager.getSubscription();
        } finally { if (timer) clearTimeout(timer); }
      }

      async function registerBrowserPush(publicKey: string): Promise<void> {
        try {
        if (!("Notification" in window) || !("PushManager" in window)) throw new Error("Nettlesaren støttar ikkje push-varsel.");
        const registration = await serviceWorkerReady;
        if (!registration) throw new Error("Service worker er ikkje tilgjengeleg");
        const permission = await Notification.requestPermission();
        if (permission !== "granted") throw new Error("Varsel vart ikkje tillate");
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
          if (!publicKey) throw new Error("Serveren manglar offentleg Push-nøkkel");
          subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes(publicKey) });
        }
        try { await notificationsApi.registerPush(subscription.toJSON()); }
        catch (error) {
          if (error instanceof HttpError && error.status === 409)
            throw new Error("Kunne ikkje registrere varsel på denne eininga. Abonnementet kan vere knytt til ein annan konto. Sjekk kontoen og prøv igjen.");
          throw error;
        }
        } finally {
          window.dispatchEvent(new Event("sproyt:push-settings-changed"));
        }
      }

      async function loadNotificationSettings() {
        try {
          const settings = await notificationsApi.get();
          notificationMode.value = settings.preferences.mode;
          notificationDirect.checked = settings.preferences.directMessages;
          notificationMentions.checked = settings.preferences.mentions;
          channelNotificationIds.clear();
          settings.channelIds.forEach((channelId) => channelNotificationIds.add(channelId));
          renderConversationDrawer();
          refreshDevelopmentPreview();
          const notificationLabel = settings.preferences.mode === "muted" ? "Varsel: ingen" : settings.preferences.mode === "weekly" ? "Varsel: kvar veke" : "Varsel: direkte";
          notificationSummaryLabel.textContent = notificationLabel;
          notificationSummary.setAttribute("aria-label", notificationLabel);
          notificationSummary.title = notificationLabel;
          notificationSummary.dataset.tooltip = notificationLabel;
          enableNotifications.disabled = !settings.enabled || !("PushManager" in window) || !("Notification" in window) || Notification.permission === "denied";
          enableNotifications.dataset.publicKey = settings.publicKey;
          notificationNotice.textContent = !settings.enabled ? "Push er ikkje konfigurert på serveren enno." : settings.subscriptions ? `${settings.subscriptions} eining(ar) tek imot varsel.` : "Varsel er ikkje slått på på denne eininga.";
        } catch (error) {
          notificationNotice.textContent = `Kunne ikkje hente varselinnstillingar: ${errorMessage(error)}`;
        }
      }

      async function setChannelNotifications(channelId: string, enabled: boolean): Promise<void> {
        if (pendingChannelNotificationIds.has(channelId)) return;
        channelNotificationErrors.delete(channelId);
        pendingChannelNotificationIds.add(channelId);
        renderConversationDrawer();
        refreshDevelopmentPreview();
        try {
          await notificationsApi.setChannel(channelId, enabled);
          if (enabled) channelNotificationIds.add(channelId);
          else channelNotificationIds.delete(channelId);
        } catch (error) {
          const message = `Kunne ikkje endre kanalvarsel: ${errorMessage(error)}`;
          channelNotificationErrors.set(channelId, message);
          notificationNotice.textContent = message;
        } finally {
          pendingChannelNotificationIds.delete(channelId);
          renderConversationDrawer();
          refreshDevelopmentPreview();
        }
      }

      requireElement("#save-notifications", HTMLButtonElement).addEventListener("click", async () => {
        try {
          if (notificationMode.value !== "instant" && notificationMode.value !== "weekly" && notificationMode.value !== "muted") throw new Error("Ugyldig varselmodus.");
          await notificationsApi.save({ mode: notificationMode.value, directMessages: notificationDirect.checked, mentions: notificationMentions.checked });
          window.dispatchEvent(new Event("sproyt:push-settings-changed"));
          notificationNotice.textContent = "Varselinnstillingane er lagra.";
          void loadNotificationSettings();
        } catch (error) {
          notificationNotice.textContent = `Kunne ikkje lagre: ${errorMessage(error)}`;
        }
      });

      enableNotifications.addEventListener("click", async () => {
        try {
          await registerBrowserPush(enableNotifications.dataset.publicKey || "");
          notificationNotice.textContent = "Varsel er slått på på denne eininga.";
          loadNotificationSettings();
        } catch (error) {
          notificationNotice.textContent = `Kunne ikkje slå på varsel: ${errorMessage(error)}`;
        }
      });

      loadNotificationSettings();

      directUser.addEventListener("change", () => {
        openDirect.disabled = !directUser.value;
        directMessageStatus.textContent = "";
      });
      openDirect.addEventListener("click", () => {
        if (!directUser.value) return;
        const selectedName = directUser.options[directUser.selectedIndex]?.textContent || "personen";
        directMessageStatus.textContent = `Opnar samtale med ${selectedName} …`;
        openDirect.disabled = true;
        if (!openDirectChannel(directUser.value)) {
          directMessageStatus.textContent = "Sprøyt er ikkje tilkopla. Vent litt og prøv igjen.";
          openDirect.disabled = false;
        }
      });
      requireElement("#show-unread", HTMLButtonElement).addEventListener("click", () => showInbox("unread"));
      requireElement("#show-mentions", HTMLButtonElement).addEventListener("click", () => showInbox("mentions"));
      requireElement("#show-tasks", HTMLButtonElement).addEventListener("click", () => showInbox("tasks"));

      const desktopSidebarStorageKey = "sproyt.desktop-sidebar-collapsed.v1";
      const compactDesktopViewport = window.matchMedia("(min-width: 641px) and (max-width: 900px)");
      function sidebarIsCollapsed() {
        return sidebar.classList.contains("desktop-collapsed");
      }
      function setDesktopSidebarCollapsed(collapsed: boolean, persist: boolean = true): void {
        const effectiveCollapsed = collapsed;
        sidebar.classList.toggle("desktop-collapsed", effectiveCollapsed);
        sidebar.classList.toggle("desktop-expanded", !effectiveCollapsed);
        appMain.classList.toggle("desktop-sidebar-collapsed", effectiveCollapsed);
        appMain.classList.toggle("desktop-sidebar-expanded", !effectiveCollapsed);
        desktopSidebarToggle.setAttribute("aria-expanded", String(!effectiveCollapsed));
        const toggleLabel = effectiveCollapsed ? "Utvid menyen" : "Kollaps menyen";
        desktopSidebarToggle.setAttribute("aria-label", toggleLabel);
        desktopSidebarToggle.title = toggleLabel;
        desktopSidebarToggle.dataset.tooltip = toggleLabel;
        desktopSidebarToggle.textContent = effectiveCollapsed ? "›" : "‹";
        if (persist) {
          storedDesktopSidebarCollapsed = collapsed;
          try { window.localStorage.setItem(desktopSidebarStorageKey, String(collapsed)); } catch (_) {}
        }
      }
      let storedDesktopSidebarCollapsed = true;
      try {
        const storedValue = window.localStorage.getItem(desktopSidebarStorageKey);
        storedDesktopSidebarCollapsed = storedValue === null ? true : storedValue === "true";
      } catch (_) {}
      setDesktopSidebarCollapsed(storedDesktopSidebarCollapsed || compactDesktopViewport.matches, false);
      desktopSidebarToggle.addEventListener("click", () => setDesktopSidebarCollapsed(!sidebarIsCollapsed()));
      compactDesktopViewport.addEventListener("change", () => setDesktopSidebarCollapsed(compactDesktopViewport.matches || storedDesktopSidebarCollapsed, false));
      function expandDesktopSidebarAndFocus(control: HTMLDetailsElement): boolean {
        if (!sidebarIsCollapsed()) return false;
        setDesktopSidebarCollapsed(false, false);
        control.open = true;
        window.requestAnimationFrame(() => control.querySelector("summary")?.focus());
        return true;
      }
      statusEditor.addEventListener("click", (event) => {
        if (event.target instanceof Element && event.target.closest("summary") && expandDesktopSidebarAndFocus(statusEditor)) event.preventDefault();
      });
      notificationEditor.addEventListener("click", (event) => {
        if (event.target instanceof Element && event.target.closest("summary") && expandDesktopSidebarAndFocus(notificationEditor)) event.preventDefault();
      });
      desktopAdvancedEntry?.addEventListener("click", () => {
        setDesktopSidebarCollapsed(false, false);
        window.requestAnimationFrame(() => {
          const control = document.querySelector<HTMLElement>(".advanced-tools button:not([disabled]), .advanced-tools input:not([disabled])");
          if (control) control.focus();
          else {
            processTitle.tabIndex = -1;
            processTitle.focus();
          }
        });
      });

      viewModeToggle.addEventListener("click", () => setRenderMode(renderMode === "raw" ? "view" : "raw"));
      function setMobileNavigationOpen(open: boolean, restoreFocus: boolean = false): void {
        if (open) {
          bottomChannelPanel.open = false;
          bottomCirclePanel.open = false;
        }
        sidebar.classList.toggle("mobile-open", open);
        if (open) {
          sidebar.setAttribute("role", "dialog");
          sidebar.setAttribute("aria-modal", "true");
          sidebar.setAttribute("aria-label", "Sprøyt-meny");
        } else {
          sidebar.removeAttribute("role");
          sidebar.removeAttribute("aria-modal");
          sidebar.removeAttribute("aria-label");
        }
        messagesEl.inert = open;
        composerArea.inert = open;
        mobileNavigationToggle.setAttribute("aria-expanded", String(open));
        if (open) {
          const firstControl = sidebar.querySelector<HTMLElement>("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary");
          firstControl?.focus();
        }
        if (restoreFocus) mobileNavigationToggle.focus();
      }
      mobileNavigationToggle.addEventListener("click", () => {
        setMobileNavigationOpen(!sidebar.classList.contains("mobile-open"));
      });
      function setMobileConversationDrawerOpen(open: boolean, restoreFocus: boolean = false): void {
        conversationDrawer.classList.toggle("mobile-open", open);
        if (open) {
          setMobileNavigationOpen(false);
          conversationDrawer.setAttribute("role", "dialog");
          conversationDrawer.setAttribute("aria-modal", "true");
          conversationDrawer.setAttribute("aria-label", "Samtalar");
          sidebar.inert = true;
          conversationHeader.inert = true;
          messagesEl.inert = true;
          composerArea.inert = true;
          conversationDrawerToggle.setAttribute("aria-label", "Lukk samtalelista");
          conversationDrawerToggle.title = "Lukk samtalelista";
          conversationDrawerToggle.textContent = "×";
          window.requestAnimationFrame(() => conversationSearch.focus());
        } else {
          conversationDrawer.removeAttribute("role");
          conversationDrawer.removeAttribute("aria-modal");
          conversationDrawer.removeAttribute("aria-label");
          sidebar.inert = false;
          conversationHeader.inert = false;
          messagesEl.inert = false;
          composerArea.inert = false;
          const collapsed = conversationDrawer.classList.contains("is-collapsed");
          const label = collapsed ? "Utvid samtalelista" : "Kollaps samtalelista";
          conversationDrawerToggle.setAttribute("aria-label", label);
          conversationDrawerToggle.title = label;
          conversationDrawerToggle.textContent = collapsed ? "›" : "‹";
          if (restoreFocus) mobileConversationsShortcut.focus();
        }
        mobileConversationsShortcut.setAttribute("aria-expanded", String(open));
      }
      mobileConversationsShortcut.addEventListener("click", () => {
        setMobileConversationDrawerOpen(!conversationDrawer.classList.contains("mobile-open"));
      });
      mobileActiveConversation.addEventListener("click", () => {
        setMobileNavigationOpen(false);
        if (!bodyInput.disabled) bodyInput.focus({ preventScroll: true });
      });
      mobilePeopleShortcut.addEventListener("click", () => channelPeopleButton.click());
      function setConversationDrawerCollapsed(collapsed: boolean): void {
        conversationDrawer.classList.toggle("is-collapsed", collapsed);
        appMain.classList.toggle("conversation-drawer-collapsed", collapsed);
        conversationDrawerToggle.setAttribute("aria-expanded", String(!collapsed));
        conversationDrawerHeaderToggle.setAttribute("aria-expanded", String(!collapsed));
        const label = collapsed ? "Utvid samtalelista" : "Kollaps samtalelista";
        conversationDrawerToggle.setAttribute("aria-label", label);
        conversationDrawerToggle.title = label;
        conversationDrawerToggle.textContent = collapsed ? "›" : "‹";
        conversationDrawerHeaderToggle.setAttribute("aria-label", label);
        conversationDrawerHeaderToggle.title = label;
        if (collapsed) window.requestAnimationFrame(() => conversationDrawerHeaderToggle.focus());
      }
      conversationDrawerToggle.addEventListener("click", () => {
        if (window.matchMedia("(max-width: 640px)").matches) {
          setMobileConversationDrawerOpen(false, true);
          return;
        }
        setConversationDrawerCollapsed(!conversationDrawer.classList.contains("is-collapsed"));
      });
      conversationDrawerHeaderToggle.addEventListener("click", () => {
        setConversationDrawerCollapsed(!conversationDrawer.classList.contains("is-collapsed"));
        if (!conversationDrawer.classList.contains("is-collapsed")) window.requestAnimationFrame(() => conversationSearch.focus());
      });
      conversationSearch.addEventListener("input", () => {
        conversationQuery = conversationSearch.value;
        renderConversationDrawer();
      });
      bottomChannelPanel.addEventListener("toggle", () => {
        if (bottomChannelPanel.open) bottomCirclePanel.open = false;
      });
      bottomCirclePanel.addEventListener("toggle", () => {
        if (bottomCirclePanel.open) {
          bottomChannelPanel.open = false;
          renderBottomNavigation();
        }
      });
      circleToolDirect.addEventListener("click", () => activateRootScope("direct"));
      circleToolShared.addEventListener("click", () => activateRootScope("shared"));
      circleToolSettings.addEventListener("click", () => {
        updateOnboardingButtons();
        if (!circleAdminDialog.open) circleAdminDialog.showModal();
        window.setTimeout(() => circleAdminClose.focus(), 0);
      });
      document.addEventListener("pointerdown", (event) => {
        if (circleAdminDialog.open) return;
        if (event.target instanceof Node && bottomNavigation.contains(event.target)) return;
        bottomChannelPanel.open = false;
        bottomCirclePanel.open = false;
      });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && threadEmojiPicker.open) {
          event.preventDefault();
          threadEmojiPicker.open = false;
          threadEmojiPicker.querySelector("summary")?.focus({ preventScroll: true });
          return;
        }
        if (event.key === "Escape" && threadPanel.open) {
          const threadReactionPicker = threadMessages.querySelector<HTMLDetailsElement>(".reaction-picker[open]");
          if (threadReactionPicker) {
            event.preventDefault();
            threadReactionPicker.open = false;
            threadReactionPicker.closest(".message")?.classList.remove("reaction-picker-requested");
            threadReactionPicker.querySelector("summary")?.focus({ preventScroll: true });
            return;
          }
        }
        if (event.key === "Escape" && conversationDrawer.classList.contains("mobile-open")) {
          event.preventDefault();
          setMobileConversationDrawerOpen(false, true);
          return;
        }
        if (event.key === "Escape" && (circleChannelDialog.open || circleAdminDialog.open || circleInviteDialog.open || threadPanel.open || mediaLightbox.open)) {
          return;
        }
        if (event.key === "Escape" && connectionStatusToggle.getAttribute("aria-expanded") === "true") {
          event.preventDefault();
          connectionStatusToggle.setAttribute("aria-expanded", "false");
          connectionStatusToggle.focus();
          return;
        }
        if (event.key === "Escape") {
          const reactionPicker = messagesEl.querySelector<HTMLDetailsElement>(".reaction-picker[open]");
          if (reactionPicker) {
            event.preventDefault();
            reactionPicker.open = false;
            reactionPicker.closest(".message")?.classList.remove("reaction-picker-requested");
            reactionPicker.querySelector("summary")?.focus({ preventScroll: true });
            return;
          }
          const messageMenu = messagesEl.querySelector<HTMLDetailsElement>(".message-menu[open]");
          if (messageMenu) {
            event.preventDefault();
            messageMenu.open = false;
            messageMenu.querySelector("summary")?.focus({ preventScroll: true });
            return;
          }
        }
        if (event.key === "Tab" && sidebar.classList.contains("mobile-open")) {
          const controls = Array.from(sidebar.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary"))
            .filter((control) => !control.hidden && control.offsetParent !== null);
          if (controls.length > 0) {
            const first = controls[0];
            const last = controls.at(-1);
            if (event.shiftKey && first && last && document.activeElement === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && last && document.activeElement === last) {
              event.preventDefault();
              if (first) first.focus();
            }
          }
        }
        if (event.key === "Tab" && conversationDrawer.classList.contains("mobile-open")) {
          const controls = Array.from(conversationDrawer.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"))
            .filter((control) => !control.hidden && control.offsetParent !== null);
          const first = controls[0];
          const last = controls.at(-1);
          if (first && last && event.shiftKey && document.activeElement === first) {
            event.preventDefault(); last.focus();
          } else if (first && last && !event.shiftKey && document.activeElement === last) {
            event.preventDefault(); first.focus();
          }
        }
        if (event.key === "Escape" && sidebar.classList.contains("mobile-open")) {
          event.preventDefault();
          setMobileNavigationOpen(false, true);
          return;
        }
        if (event.key === "Escape" && bottomChannelPanel.open) {
          event.preventDefault();
          closeBottomNavigation(bottomChannelPanel, bottomChannelToggle);
          return;
        }
        if (event.key === "Escape" && bottomCirclePanel.open) {
          event.preventDefault();
          closeBottomNavigation(bottomCirclePanel, bottomCircleToggle);
          return;
        }
      });
      const requestCircleCreation = (name: string): void => {
        const trimmed = name.trim();
        if (trimmed.length < 2 || pendingCircleCreationRequestId) return;
        const requestId = sendCommand("create_circle", { name: trimmed, slug: slugify(trimmed) });
        if (!requestId) createCircleStatus.textContent = "Sprøyt er ikkje tilkopla. Prøv igjen om litt.";
        else {
          pendingCircleCreationRequestId = requestId;
          createCircleForm.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = true;
          createCircleStatus.textContent = "Lagar kretsen …";
        }
      };
      createCircleButton.addEventListener("click", () => requestCircleCreation(circleName.value));
      createCircleFromDrawer.addEventListener("click", () => {
        const mobile = window.matchMedia("(max-width: 640px)").matches;
        createCircleDialog.dataset.returnFocus = mobile ? "mobile" : "drawer";
        if (mobile) setMobileConversationDrawerOpen(false);
        createCircleName.value = "";
        createCircleStatus.textContent = "Prat blir laga automatisk.";
        createCircleDialog.showModal();
        window.setTimeout(() => createCircleName.focus(), 0);
      });
      createCircleForm.addEventListener("submit", (event) => {
        event.preventDefault();
        requestCircleCreation(createCircleName.value);
      });
      circleName.addEventListener("input", updateOnboardingButtons);
      invitationToken.addEventListener("input", updateOnboardingButtons);
      circleSelect.addEventListener("change", updateOnboardingButtons);
      circleSelect.addEventListener("change", () => {
        if (circleSelect.value) {
          setActiveCircle(circleSelect.value);
          sendCommand("list_joinable_channels", { circle_id: circleSelect.value });
        } else {
          clearActiveCircle();
        }
      });
      channelMember.addEventListener("change", updateOnboardingButtons);
      inviteChannelMember.addEventListener("click", () => {
        const channel = knownChannels.find((item) => item.id === channelDetailsDialog.dataset.channelId);
        if (!channel?.circle_id || !channelMember.value) return;
        channelMemberStatus.textContent = "Lagar invitasjonen …";
        const requestId = sendCommand("create_invitation", {
          target: { type: "channel", circle_id: channel.circle_id, channel_id: channel.id }
        });
        if (requestId) pendingChannelInvitationRecipients.set(requestId, channelMember.value);
      });
      addChannelMember.addEventListener("click", () => {
        const channelId = channelDetailsDialog.dataset.channelId;
        if (channelId && channelMember.value) {
          channelMemberStatus.textContent = "Legg brukaren til …";
          sendCommand("add_channel_member", { channel_id: channelId, user_id: channelMember.value });
        }
      });
      createCircleInvitationButton.addEventListener("click", () => {
        if (circleSelect.value) sendCommand("create_invitation", { target: { type: "circle", circle_id: circleSelect.value } });
      });
      acceptInvitationButton.addEventListener("click", () => {
        const token = invitationValueToToken(invitationToken.value);
        if (token) {
          onboardingNotice.textContent = "Kontrollerer invitasjonen …";
          sendCommand("accept_invitation", { token });
        }
      });
      copyInvitation.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(invitationToken.value);
          onboardingNotice.textContent = "Invitasjonslenkja er kopiert. Send henne til venen du vil invitere.";
        } catch (_) {
          invitationToken.focus();
          invitationToken.select();
          onboardingNotice.textContent = "Kopier den markerte lenkja og send henne til venen din.";
        }
      });
      createAgentAccessButton.addEventListener("click", createTemporaryAgentAccess);
      copyAgentCredentialButton.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(agentCredential.value);
          agentAccessNotice.textContent = "Credential er kopiert. Handsam han som eit passord.";
        } catch (_) {
          agentCredential.hidden = false;
          agentCredential.focus();
          agentCredential.select();
          agentAccessNotice.textContent = "Kopier den markerte credentialen manuelt.";
        }
      });
      revokeAgentAccessButton.addEventListener("click", revokeTemporaryAgentAccess);
      deleteCircleButton.addEventListener("click", () => {
        if (!circleSelect.value) return;
        const selected = circleSelect.options[circleSelect.selectedIndex]?.textContent || "denne vennekretsen";
        if (window.confirm(`Slett ${selected} og all chat- og prosesshistorikk permanent?`)) {
          sendCommand("delete_circle", { circle_id: circleSelect.value });
        }
      });
      messagesEl.addEventListener("scroll", () => {
        if (!developmentPreviewActive) legacyChannelScroll.onScroll();
      }, { passive: true });
      exportButton.addEventListener("click", async () => {
        try {
          const response = await fetch("/api/v1/me/export", {
            credentials: "same-origin"
          });
          if (!response.ok) throw await HttpClient.error(response);
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = "sproyt-export.json";
          link.click();
          URL.revokeObjectURL(url);
          pushSystem("Dataeksporten er laga.");
        } catch (error) {
          pushSystem(`Kunne ikkje eksportere data: ${errorMessage(error)}`);
        }
      });
      const [enableHeartButton, startProcessButton, refreshProcessButton, inspectProcessButton, processYesButton, processNoButton] = processButtons;
      if (!enableHeartButton || !startProcessButton || !refreshProcessButton || !inspectProcessButton || !processYesButton || !processNoButton) {
        throw new Error("Manglar påkravde prosesskontrollar");
      }
      enableHeartButton.addEventListener("click", () => setHeartFeature(true));
      startProcessButton.addEventListener("click", startEventPlanning);
      refreshProcessButton.addEventListener("click", refreshProcess);
      inspectProcessButton.addEventListener("click", inspectProcess);
      processYesButton.addEventListener("click", () => answerProcess("yes"));
      processNoButton.addEventListener("click", () => answerProcess("no"));

      function slugify(value: string): string {
        return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      }

      function scopedCircleChannelSlug(circleId: string, value: string): string {
        const scope = circleId.replace(/-/g, "");
        const base = slugify(value).replace(/^-+|-+$/g, "") || "kanal";
        return `${scope}-${base.slice(0, 47)}`;
      }

      function invitationValueToToken(value: string): string {
        const candidate = value.trim();
        if (!candidate) return "";
        const meta = candidate.match(/^\[\[invite:([A-Za-z0-9_-]{32,128})\]\]$/);
        if (meta?.[1]) return meta[1];
        try {
          const url = new URL(candidate, window.location.origin);
          return url.searchParams.get("invite") || candidate;
        } catch (_) {
          return candidate;
        }
      }

      function markDeliveryUncertain(requestId: string): void {
        const message = pendingMessages.get(requestId);
        if (message) {
          pendingMessages.delete(requestId);
          uncertainMessages.set(requestId, message);
          navigation.persistChannelDraft(message.channelId, message.draft);
          if (activeChannelId === message.channelId) {
            channelComposer.readOnly = true;
            syncComposerState();
            setConnected(false, "Kontrollerer om meldinga kom fram …");
          }
        }
        const reply = pendingThreadReplies.get(requestId);
        if (reply) {
          pendingThreadReplies.delete(requestId);
          uncertainThreadReplies.set(requestId, reply);
          navigation.persistThreadDraft(reply.channelId, reply.rootId, reply.draft);
          if (activeChannelId === reply.channelId && activeThreadRootId === reply.rootId) {
            composerController.threadReadOnly = true;
            syncThreadComposer();
          }
        }
      }

      function reconcileUncertainDeliveries(channelId: string, _messages: readonly ChatMessage[]): void {
        for (const [requestId, pending] of uncertainMessages) {
          if (pending.channelId !== channelId) continue;
          if (!retriedUncertainRequests.has(requestId) && activeChannelId === channelId) {
            if (resendCommand(requestId, "send_message", { channel_id: channelId, body: pending.body })) {
              retriedUncertainRequests.add(requestId);
              channelComposer.readOnly = true;
              setConnected(true, "Avklarer sendinga …");
            }
          }
        }
        for (const [requestId, pending] of uncertainThreadReplies) {
          if (pending.channelId !== channelId) continue;
          if (!retriedUncertainRequests.has(requestId) && activeChannelId === channelId) {
            if (resendCommand(requestId, "send_message", { channel_id: channelId, parent_message_id: pending.rootId, body: pending.body })) {
              retriedUncertainRequests.add(requestId);
              if (activeThreadRootId === pending.rootId) { composerController.threadReadOnly = true; syncThreadComposer(); }
            }
          }
        }
      }

      function finishPendingMessage(requestId: string | undefined, message: ChatMessage): void {
        if (!requestId) return;
        if (shares.isShare(requestId) || durableOutbox.pending().some(entry => entry.requestId === requestId && entry.source === "share-target")) {
          const entry = durableOutbox.pending().find(entry => entry.requestId === requestId);
          if (!entry || entry.channelId !== message.channel_id || entry.body !== message.body || message.sender_id !== currentParticipantId) return;
          void shares.accepted(requestId).then(() => durableOutbox.acknowledge(requestId)).catch(() => shares.failed("Kvitteringa kunne ikkje lagrast lokalt"));
          return;
        }
        const pending = pendingMessages.get(requestId) ?? uncertainMessages.get(requestId);
        if (!pending) return;
        if (message?.channel_id !== pending.channelId || message?.body !== pending.body) {
          console.warn("Sendekvitteringa samsvarar ikkje med kommandoen", {
            requestId,
            requestedChannelId: pending.channelId,
            acceptedChannelId: message?.channel_id,
            acceptedMessageId: message?.id
          });
          failPendingMessage(requestId, "tenaren svarte med ei eldre meldingskvittering; utkastet er bevart");
          return;
        }
        pendingMessages.delete(requestId); uncertainMessages.delete(requestId); retriedUncertainRequests.delete(requestId);
        void durableOutbox.acknowledge(requestId).catch(() => {});
        navigation.persistChannelDraft(pending.channelId, "");
        pendingMedia = pendingMedia.filter((media) => !pending.mediaIds.includes(media.id));
        if (message?.channel_id === activeChannelId) {
          channelComposer.readOnly = false;
          renderMediaPreviews();
          setUploadStatus("");
          bodyInput.focus();
          syncComposerState();
        }
        setConnected(connectionSupervisor.snapshot().connected, "Tilkopla");
      }

      function pendingMessageToReveal(message: ChatMessage, requestId: string | null = null): PendingMessage | null {
        if (message.sender_id !== currentParticipantId) return null;
        const requested = requestId ? pendingMessages.get(requestId) ?? uncertainMessages.get(requestId) : null;
        if (requested?.channelId === message.channel_id && requested.body === message.body) return requested;
        return [...pendingMessages.values()].find((pending) =>
          pending.channelId === message.channel_id && pending.body === message.body
        ) || null;
      }

      function failPendingMessage(requestId: string | undefined, message: string, permanent = false): void {
        if (!requestId) return;
        if (shares.isShare(requestId) || durableOutbox.pending().some(entry => entry.requestId === requestId && entry.source === "share-target")) {
          shares.failed(message);
          if (permanent) void shares.rejected(requestId, message).then(() => durableOutbox.permanentFailure(requestId)).catch(() => shares.failed("Avvisinga kunne ikkje lagrast lokalt"));
          return;
        }
        const pending = pendingMessages.get(requestId) ?? uncertainMessages.get(requestId);
        if (!pending) return;
        pendingMessages.delete(requestId); uncertainMessages.delete(requestId); retriedUncertainRequests.delete(requestId);
        if (permanent) void durableOutbox.permanentFailure(requestId).catch(() => {});
        navigation.persistChannelDraft(pending.channelId, pending.draft);
        if (activeChannelId === pending.channelId) {
          channelComposer.readOnly = false;
          if (channelComposer.draft.trim().length === 0) channelComposer.draft = pending.draft;
          persistActiveDraft(); syncComposerState();
          setConnected(connectionSupervisor.snapshot().connected, `Meldinga vart ikkje sendt: ${message}`);
          bodyInput.focus();
        }
      }

      function finishPendingThreadReply(requestId: string | undefined, message: ChatMessage): void {
        if (!requestId) return;
        const pending = pendingThreadReplies.get(requestId) ?? uncertainThreadReplies.get(requestId);
        if (!pending) return;
        pendingThreadReplies.delete(requestId); uncertainThreadReplies.delete(requestId); retriedUncertainRequests.delete(requestId);
        const state = threadComposerState(pending.rootId);
        if (message?.parent_message_id !== pending.rootId || message?.channel_id !== pending.channelId || message?.body !== pending.body) {
          if (state) state.draft = pending.draft;
          if (activeThreadRootId === pending.rootId) composerController.threadReadOnly = false;
          persistThreadDraft(pending.rootId, pending.channelId);
          setConnected(connectionSupervisor.snapshot().connected, "Tråden fekk ei ugyldig sendekvittering; svaret er bevart");
          syncThreadComposer();
          return;
        }
        void durableOutbox.acknowledge(requestId).catch(() => {});
        navigation.persistThreadDraft(pending.channelId, pending.rootId, "");
        if (state) state.media = state.media.filter((media) => !pending.mediaIds.includes(media.id));
        if (state) state.draft = "";
        clearThreadDraft(pending.rootId, pending.channelId);
        if (activeThreadRootId === pending.rootId) { composerController.threadReadOnly = false; renderThreadMediaPreviews(); }
        return;
      }

      function failPendingThreadReply(requestId: string | undefined, message: string, permanent = false): boolean {
        if (!requestId) return false;
        const pending = pendingThreadReplies.get(requestId) ?? uncertainThreadReplies.get(requestId);
        if (!pending) return false;
        pendingThreadReplies.delete(requestId); uncertainThreadReplies.delete(requestId); retriedUncertainRequests.delete(requestId);
        if (permanent) void durableOutbox.permanentFailure(requestId).catch(() => {});
        const state = threadComposerState(pending.rootId);
        if (state) state.draft = pending.draft;
        if (state && developmentPreviewActive) {
          state.status = `Trådsvaret vart ikkje sendt: ${message}`;
          state.statusKind = "error";
        }
        navigation.persistThreadDraft(pending.channelId, pending.rootId, pending.draft);
        if (activeChannelId === pending.channelId && activeThreadRootId === pending.rootId) {
          composerController.threadReadOnly = false;
          setConnected(connectionSupervisor.snapshot().connected, `Trådsvaret vart ikkje sendt: ${message}`);
          syncThreadComposer();
        }
        return true;
      }

      function setConnected(connected: boolean, status: string): void {
        applicationStore.updateConnection({ connected, status });
        setConnectionStatus(status);
        const writableChannel = connected
          && activeChannelId !== null
          && connectionSupervisor.snapshot().subscribedChannelId === activeChannelId;
        const activeMessagePending = [...pendingMessages.values()].some((pending) => pending.channelId === activeChannelId)
          || [...uncertainMessages.values()].some((pending) => pending.channelId === activeChannelId);
        bodyInput.disabled = !writableChannel;
        channelComposer.readOnly = activeMessagePending;
        const uploading = activeChannelId !== null && (channelUploads.get(activeChannelId)?.count ?? 0) > 0;
        sendButton.disabled = !writableChannel || activeMessagePending || uploading;
        attachMediaButton.disabled = !writableChannel || activeMessagePending || uploading;
        messageEmojiPicker.setAttribute("aria-disabled", String(!writableChannel || activeMessagePending));
        syncComposerState();
        syncThreadComposer();
        circleButtons.forEach((button) => { button.disabled = !connected; });
        exportButton.disabled = !connected;
        processButtons.forEach((button) => { button.disabled = !connected; });
        updateOnboardingButtons();
      }

      function setConnectionStatus(status: string): void {
        applicationStore.updateConnection({ status });
        const connection = applicationStore.snapshot.connection;
        connectionStatusText.textContent = connection.status;
        const routine = connection.status === "Tilkopla";
        const reconnecting = /^(Fornyar økta|Gjenopprettar samtalen|Koplar til)/.test(connection.status);
        statusEl.dataset.routine = String(routine);
        connectionStatusDot.dataset.routine = String(routine);
        connectionStatusDot.dataset.reconnecting = String(reconnecting);
        connectionStatusToggle.setAttribute("aria-label", `Sambandsstatus: ${connection.status}`);
        connectionStatusToggle.title = connection.status;
      }

      function updateOnboardingButtons() {
        const connected = connectionSupervisor.snapshot().connected;
        createCircleFromDrawer.disabled = !connected;
        createCircleButton.disabled = !connected || circleName.value.trim().length < 2;
        createCircleInvitationButton.disabled = !connected || !circleSelect.value;
        acceptInvitationButton.disabled = !connected || !invitationValueToToken(invitationToken.value);
        const selectedCircle = knownCircles.get(circleSelect.value);
        deleteCircleButton.hidden = selectedCircle?.role !== "owner";
        deleteCircleButton.disabled = !connected || selectedCircle?.role !== "owner";
        const memberChannel = knownChannels.find((channel) => channel.id === channelDetailsDialog.dataset.channelId);
        const canManageMember = connected && channelMember.value && memberChannel && ["owner", "moderator"].includes(memberChannel.role);
        addChannelMember.disabled = !canManageMember;
        inviteChannelMember.disabled = !canManageMember || !memberChannel.circle_id;
      }

      async function setHeartFeature(enabled: boolean): Promise<void> {
        if (!circleSelect.value) {
          pushSystem("Vel ein vennekrets før event-planlegging blir slått på.");
          return;
        }
        try {
          await processesApi.setHeartFeature(circleSelect.value, enabled);
          pushSystem(enabled ? "Event-planlegging er slått på for kretsen." : "Event-planlegging er slått av.");
        } catch (error) {
          pushSystem(`Kunne ikkje endre event-planlegging: ${error instanceof Error ? error.message : "ukjend feil"}`);
        }
      }

      async function startEventPlanning() {
        if (!activeChannelId || !circleSelect.value) {
          pushSystem("Vel ein kretskanal før du startar planlegging.");
          return;
        }
        try {
          processId.value = await processesApi.startEventPlanning({ channelId: activeChannelId, requestId: crypto.randomUUID(), title: processTitle.value.trim() || "Event-planlegging" });
          await refreshProcess();
        } catch (error) {
          pushSystem(`Kunne ikkje starte planlegging: ${error instanceof Error ? error.message : "ukjend feil"}`);
        }
      }

      async function refreshProcess() {
        const id = processId.value.trim();
        if (!id) return;
        try {
          renderProcess(await processesApi.get(id));
        } catch (error) {
          pushSystem(`Kunne ikkje hente prosess: ${error instanceof Error ? error.message : "ukjend feil"}`);
        }
      }

      async function inspectProcess() {
        const id = processId.value.trim();
        if (!id) return;
        try {
          await processesApi.inspect(id, crypto.randomUUID());
          pushSystem("Heart-status er lagd i den varige køen. Oppdater status om litt.");
        } catch (error) {
          pushSystem(`Kunne ikkje hente Heart-status: ${error instanceof Error ? error.message : "ukjend feil"}`);
        }
      }

      async function answerProcess(answer: "yes" | "no"): Promise<void> {
        const id = processId.value.trim();
        if (!id) return;
        try {
          await processesApi.answer(id, crypto.randomUUID(), answer);
          pushSystem(`Svaret «${answer}» er lagd i den varige køen.`);
        } catch (error) {
          pushSystem(`Kunne ikkje svare på prosessen: ${error instanceof Error ? error.message : "ukjend feil"}`);
        }
      }

      function renderProcess(view: ProcessView): void {
        processView.replaceChildren();
        processView.hidden = false;
        const heading = document.createElement("strong");
        heading.textContent = `${view.process.definitionName}: ${view.process.status}`;
        processView.append(heading);
        for (const event of view.events) {
          const article = document.createElement("article");
          article.className = "process-event";
          const meta = document.createElement("span");
          meta.className = "meta";
          meta.textContent = `${event.eventType} · ${event.actorId}`;
          const payload = document.createElement("pre");
          payload.textContent = JSON.stringify(event.payload, null, 2);
          article.append(meta, payload);
          processView.append(article);
        }
      }

      function setRenderMode(mode: "view" | "raw"): void {
        renderMode = mode;
        const showsSource = mode === "raw";
        viewModeToggle.setAttribute("aria-checked", String(showsSource));
        const label = showsSource ? "Vis normalvising" : "Vis kjeldekode";
        viewModeToggle.setAttribute("aria-label", label);
        viewModeToggle.title = label;
        renderTimeline();
      }

      function circleInvitePersonKey(circleId: string, userId: string): string {
        return `${circleId}:${userId}`;
      }

      function circleInviteInitials(name: string): string {
        const parts = name.trim().split(/\s+/).filter(Boolean);
        return (parts.length > 1 ? `${parts[0]?.[0] || ""}${parts.at(-1)?.[0] || ""}` : parts[0]?.slice(0, 2) || "?").toLocaleUpperCase();
      }

      function eligibleCircleInviteUsers(circleId: string): UserProfile[] | null {
        const circleUsers = knownCircleUsers.get(circleId);
        if (!circleUsers) return null;
        const memberIds = new Set(circleUsers.map((user) => user.id));
        return knownUsers
          .filter((user) => user.kind === "human" && user.id !== currentParticipantId && !memberIds.has(user.id))
          .sort((left, right) => left.display_name.localeCompare(right.display_name));
      }

      function renderCircleInviteUsers(): void {
        const circleId = circleInviteDialog.dataset.circleId;
        if (!circleId) return;
        const users = eligibleCircleInviteUsers(circleId);
        circleInviteList.replaceChildren();
        if (!users) {
          const loading = document.createElement("li");
          loading.textContent = "Hentar menneske i kretsen …";
          circleInviteList.append(loading);
          circleInviteCount.textContent = "";
          return;
        }
        const query = circleInviteSearch.value.trim().toLocaleLowerCase();
        const visible = users.filter((user) => `${user.display_name} ${mentionHandle(user)}`.toLocaleLowerCase().includes(query));
        circleInviteCount.textContent = query
          ? `${visible.length} av ${users.length} kan inviterast`
          : `${users.length} ${users.length === 1 ? "person kan" : "personar kan"} inviterast`;
        if (visible.length === 0) {
          const empty = document.createElement("li");
          empty.textContent = query ? "Ingen personar passar søket." : "Alle registrerte Sprøyt-brukarar er allereie med.";
          circleInviteList.append(empty);
          return;
        }
        for (const user of visible) {
          const item = document.createElement("li");
          item.className = "circle-invite-person";
          const avatar = document.createElement("span");
          avatar.className = "circle-invite-avatar";
          avatar.textContent = circleInviteInitials(user.display_name);
          avatar.setAttribute("aria-hidden", "true");
          const identity = document.createElement("span");
          identity.className = "circle-invite-person-name";
          identity.textContent = user.display_name;
          const key = circleInvitePersonKey(circleId, user.id);
          const progress = circleInvitePersonStatuses.get(key);
          const detail = document.createElement("small");
          detail.textContent = progress || `@${mentionHandle(user)} · ikkje i kretsen`;
          identity.append(detail);
          const invite = document.createElement("button");
          invite.type = "button";
          const sent = progress === "Sendt i DM";
          const pending = progress === "Lagar invitasjonen …" || progress === "Opnar direktemeldinga …";
          invite.textContent = sent ? "Sendt ✓" : "Inviter";
          invite.disabled = sent || pending || !connectionSupervisor.snapshot().connected;
          invite.setAttribute("aria-label", sent ? `Invitasjonen til ${user.display_name} er sendt` : `Inviter ${user.display_name} til kretsen`);
          invite.addEventListener("click", () => {
            circleInvitePersonStatuses.set(key, "Lagar invitasjonen …");
            renderCircleInviteUsers();
            const requestId = sendCommand("create_invitation", { target: { type: "circle", circle_id: circleId } });
            if (requestId) pendingCircleInvitationRecipients.set(requestId, { circleId, userId: user.id });
            else {
              circleInvitePersonStatuses.set(key, "Sprøyt er ikkje tilkopla. Prøv igjen.");
              renderCircleInviteUsers();
            }
          });
          item.append(avatar, identity, invite);
          circleInviteList.append(item);
        }
      }

      function openCircleInviteDialog(circleId: string): void {
        const circle = knownCircles.get(circleId);
        if (!circle || !["owner", "moderator"].includes(circle.role)) return;
        circleInviteDialog.dataset.circleId = circleId;
        circleInviteTitle.textContent = `Inviter til ${circle.name}`;
        circleInviteSearch.value = "";
        circleEnrollmentEmail.value = "";
        circleEnrollmentName.value = "";
        circleEnrollmentForm.hidden = false;
        circleInviteStatus.textContent = "Hentar ferske personlister …";
        circleInviteLink.value = "";
        circleInviteLinkActions.hidden = true;
        createCircleShareLink.disabled = false;
        createCircleShareLink.textContent = "Del invitasjonslenkje";
        renderCircleInviteUsers();
        if (window.matchMedia("(max-width: 640px)").matches) setMobileConversationDrawerOpen(false);
        circleInviteDialog.showModal();
        circleInviteSearch.focus();
        const usersRequest = sendCommand("list_users");
        const membersRequest = sendCommand("list_circle_users", { circle_id: circleId });
        if (!usersRequest || !membersRequest) circleInviteStatus.textContent = "Sprøyt er ikkje tilkopla. Vent litt og prøv igjen.";
      }

      function failPendingCircleInvitationRequest(requestId: string, message: string): void {
        const invitation = pendingCircleInvitationRecipients.get(requestId) || pendingCircleDirectInvitations.get(requestId);
        if (invitation) {
          circleInvitePersonStatuses.set(circleInvitePersonKey(invitation.circleId, invitation.userId), message);
          pendingCircleInvitationRecipients.delete(requestId);
          pendingCircleDirectInvitations.delete(requestId);
          pendingDirectInvitationMessages.delete(requestId);
        }
        const sharedCircleId = pendingCircleShareInvitations.get(requestId);
        if (sharedCircleId) {
          pendingCircleShareInvitations.delete(requestId);
          createCircleShareLink.disabled = false;
          if (circleInviteDialog.dataset.circleId === sharedCircleId) circleInviteStatus.textContent = message;
        }
        if (invitation && circleInviteDialog.open && circleInviteDialog.dataset.circleId === invitation.circleId) renderCircleInviteUsers();
      }

      function failPendingCircleInvitations(message: string): void {
        const requestIds = new Set([
          ...pendingCircleInvitationRecipients.keys(),
          ...pendingCircleDirectInvitations.keys(),
          ...pendingCircleShareInvitations.keys()
        ]);
        requestIds.forEach((requestId) => failPendingCircleInvitationRequest(requestId, message));
      }

      function renderKnownUsers() {
        const selectedUserId = directUser.value;
        directUser.replaceChildren(new Option("Vel brukar", ""));
        knownUsers.filter((user) => user.id !== currentParticipantId).forEach((user) => {
          const handle = mentionHandle(user);
          const status = [user.status_emoji, user.status_text].filter(Boolean).join(" ");
          const label = `${profileIdentity(user)}${status ? ` · ${status}` : ""}`;
          directUser.add(new Option(label, user.id));
        });
        if ([...directUser.options].some((option) => option.value === selectedUserId)) {
          directUser.value = selectedUserId;
        }
        refreshChannelMemberOptions(channelDetailsDialog.dataset.channelId);
        if (circleInviteDialog.open) renderCircleInviteUsers();
        const own = knownUsers.find((user) => user.id === currentParticipantId);
        if (own) {
          if (!profileDisplayNameDirty) profileDisplayName.value = own.display_name;
          identityDisplayName.textContent = own.display_name;
          if (!statusDraft.dirty) {
            statusDraft.emoji = own.status_emoji || "";
            statusDraft.text = own.status_text || "";
            statusEmoji.value = statusDraft.emoji;
            statusText.value = statusDraft.text;
          }
          document.querySelectorAll<HTMLElement>("#status-emoji-options [data-emoji]").forEach((button) => {
            button.setAttribute("aria-pressed", String(button.dataset.emoji === statusEmoji.value));
          });
          const statusLabel = own.status_text || own.status_emoji
            ? `${own.status_emoji || ""} ${own.status_text || ""}`.trim()
            : "Set status";
          currentStatusIcon.textContent = own.status_emoji || "🙂";
          currentStatusLabel.textContent = statusLabel;
          currentStatus.setAttribute("aria-label", statusLabel);
          currentStatus.title = statusLabel;
          currentStatus.dataset.tooltip = statusLabel;
        }
        openDirect.disabled = !directUser.value;
        if (directMessageDialog.open) {
          directMessageStatus.textContent = directUser.options.length > 1
            ? ""
            : "Ingen andre brukarar er registrerte enno.";
        }
      }

      function openDirectMessageDialog() {
        directUser.value = "";
        openDirect.disabled = true;
        directMessageStatus.textContent = "Hentar fersk personliste …";
        directMessageDialog.showModal();
        directUser.focus();
        if (!sendCommand("list_users")) {
          directMessageStatus.textContent = "Sprøyt er ikkje tilkopla. Vent litt og prøv igjen.";
        }
      }

      function activeProfile(userId: string | null | undefined): UserProfile | undefined {
        return knownUsers.find((user) => user.id === userId);
      }

      function directChannelLabel(channel: Channel | null | undefined): string {
        return directConversationTitle(channel, knownUsers);
      }

      function profileStatus(profile: UserProfile | null | undefined): Readonly<{ symbol: string; text: string; label: string }> | null {
        if (!profile || (!profile.status_emoji && !profile.status_text)) return null;
        return {
          symbol: profile.status_emoji || "●",
          text: profile.status_text || "",
          label: [profile.status_emoji, profile.status_text].filter(Boolean).join(" ")
        };
      }

      function appendProfileStatus(target: HTMLElement, userId: string | null | undefined): void {
        const status = profileStatus(activeProfile(userId));
        if (!status) return;
        const indicator = document.createElement("span");
        indicator.className = "profile-status";
        indicator.textContent = status.symbol;
        indicator.title = status.label;
        indicator.setAttribute("aria-label", `Status: ${status.label}`);
        target.append(indicator);
      }

      function refreshVisibleProfileStatuses(userId: string | null = null): void {
        document.querySelectorAll<HTMLElement>("[data-profile-user-id]").forEach((target) => {
          if (userId && target.dataset.profileUserId !== userId) return;
          target.querySelector(".profile-status")?.remove();
          appendProfileStatus(target, target.dataset.profileUserId);
        });
      }

      function renderConversationIdentity() {
        const channel = knownChannels.find((item) => item.id === activeChannelId);
        conversationCircle.hidden = true;
        conversationCircle.textContent = "";
        conversationContext.hidden = true;
        conversationContext.replaceChildren();
        conversationPeerStatus.hidden = true;
        conversationPeerStatus.replaceChildren();
        channelPeopleButton.disabled = !channel;
        mobilePeopleShortcut.disabled = !channel;
        const channelUsers = channel ? knownChannelUsers.get(channel.id) : null;
        channelPeopleButton.textContent = channelUsers ? `👥 ${channelUsers.length}` : "👥";
        channelPeopleButton.setAttribute("aria-label", channelUsers
          ? `Vis dei ${channelUsers.length} menneska i kanalen`
          : "Vis menneska i kanalen");
        if (channel?.description) {
          renderMarkdown(channel.description, conversationContext);
          conversationContext.hidden = false;
        }
        if (!channel) return;
        const peer = channel.direct_user_id ? activeProfile(channel.direct_user_id) : null;
        conversationTitle.textContent = channel.is_direct && channel.direct_user_id
          ? (peer ? profileIdentity(peer) : channel.name)
          : channel.name;
        conversationCircle.textContent = channel.circle_id
          ? (knownCircles.get(channel.circle_id)?.name || "Vennekrets")
          : channel.is_personal ? "Privat chatlogg" : (channel.is_direct ? "Direktemelding" : "Felles");
        conversationCircle.hidden = false;
        const status = profileStatus(peer);
        if (!peer || !status) return;
        conversationPeerStatus.hidden = false;
        const symbol = document.createElement("span");
        symbol.textContent = status.symbol;
        symbol.title = status.label;
        symbol.setAttribute("aria-label", `Status: ${status.label}`);
        conversationPeerStatus.append(symbol);
        if (status.text) conversationPeerStatus.append(document.createTextNode(` ${status.text}`));
      }

      function rerenderOpenChannelMembers(): void {
        const channelId = channelDetailsDialog.dataset.channelId;
        if (channelDetailsDialog.open && channelId) renderChannelMembers(channelId);
      }

      function failPendingPeopleDirectRequest(requestId: string, message: string): void {
        const userId = pendingPeopleDirectRequests.get(requestId);
        if (!userId) return;
        pendingPeopleDirectRequests.delete(requestId);
        peopleDirectStatuses.set(userId, message);
        rerenderOpenChannelMembers();
      }

      function failPendingPeopleDirectRequests(message: string): void {
        for (const requestId of [...pendingPeopleDirectRequests.keys()]) {
          failPendingPeopleDirectRequest(requestId, message);
        }
      }

      function openDirectFromChannelMember(profile: UserProfile): void {
        if ([...pendingPeopleDirectRequests.values()].some((userId) => userId === profile.id)) return;
        const requestId = openDirectChannel(profile.id);
        if (!requestId) {
          peopleDirectStatuses.set(profile.id, "Ikkje tilkopla enno. Prøv igjen.");
          rerenderOpenChannelMembers();
          return;
        }
        pendingPeopleDirectRequests.set(requestId, profile.id);
        peopleDirectStatuses.set(profile.id, `Opnar samtale med ${profile.display_name} …`);
        rerenderOpenChannelMembers();
      }

      function renderChannelMembers(channelId: string): void {
        const users = knownChannelUsers.get(channelId) || [];
        const query = channelMemberSearch.value
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLocaleLowerCase("nb-NO")
          .trim();
        // The signed-in person is implicit in a channel's member list.  The
        // browser is primarily a way to reach the other people here.
        const otherUsers = users.filter((profile) => profile.id !== currentParticipantId);
        const visibleUsers = query
          ? otherUsers.filter((profile) => `${profile.display_name} ${profile.handle || ""}`
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLocaleLowerCase("nb-NO")
            .includes(query))
          : otherUsers;
        if (channelId === activeChannelId) {
          channelPeopleButton.textContent = `👥 ${users.length}`;
          channelPeopleButton.setAttribute("aria-label", `Vis dei ${users.length} menneska i kanalen`);
        }
        channelMemberSearch.disabled = false;
        channelMemberCount.textContent = query
          ? `Viser ${visibleUsers.length} av ${otherUsers.length}`
          : `${otherUsers.length} andre menneske`;
        channelMemberList.replaceChildren();
        if (otherUsers.length === 0) {
          const empty = document.createElement("li");
          empty.textContent = "Ingen andre menneske i kanalen enno.";
          channelMemberList.append(empty);
          return;
        }
        if (visibleUsers.length === 0) {
          const empty = document.createElement("li");
          empty.textContent = "Ingen namn passar søket.";
          channelMemberList.append(empty);
          return;
        }
        visibleUsers.forEach((profile) => {
          const item = document.createElement("li");
          item.dataset.profileUserId = profile.id;
          const name = document.createElement("span");
          name.className = "channel-member-name";
          name.textContent = profileIdentity(profile);
          item.append(name);
          appendProfileStatus(item, profile.id);
          const action = document.createElement("button");
          action.type = "button";
          action.className = "channel-member-direct";
          action.textContent = "💬";
          action.setAttribute("aria-label", `Start direktesamtale med ${profile.display_name}`);
          action.title = `Start direktesamtale med ${profile.display_name}`;
          action.disabled = [...pendingPeopleDirectRequests.values()].includes(profile.id);
          action.addEventListener("click", () => openDirectFromChannelMember(profile));
          item.append(action);
          const status = peopleDirectStatuses.get(profile.id);
          if (status) {
            item.classList.add("has-direct-status");
            const statusElement = document.createElement("span");
            statusElement.className = "channel-member-direct-status";
            statusElement.textContent = status;
            statusElement.setAttribute("role", "status");
            item.append(statusElement);
          }
          channelMemberList.append(item);
        });
        refreshChannelMemberOptions(channelId);
      }

      function refreshChannelMemberOptions(channelId: string | null | undefined): void {
        if (!channelId) return;
        const channel = knownChannels.find((item) => item.id === channelId);
        const memberIds = new Set((knownChannelUsers.get(channelId) || []).map((user) => user.id));
        const eligibleUsers = channel?.circle_id ? (knownCircleUsers.get(channel.circle_id) || []) : knownUsers;
        channelMember.replaceChildren(new Option("Vel brukar", ""));
        eligibleUsers
          .filter((user) => user.id !== currentParticipantId && !memberIds.has(user.id))
          .forEach((user) => {
            const status = [user.status_emoji, user.status_text].filter(Boolean).join(" ");
            channelMember.add(new Option(`${profileIdentity(user)}${status ? ` · ${status}` : ""}`, user.id));
          });
        updateOnboardingButtons();
      }

      function showChannelMemberLoadError(channelId: string, message: string): void {
        channelMemberSearch.disabled = false;
        channelMemberCount.textContent = "";
        channelMemberList.replaceChildren();
        const item = document.createElement("li");
        const text = document.createElement("span");
        text.textContent = message;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Prøv igjen";
        retry.addEventListener("click", () => requestChannelMembers(channelId));
        item.append(text, retry);
        channelMemberList.append(item);
      }

      function requestChannelMembers(channelId: string): void {
        channelMemberSearch.disabled = true;
        channelMemberCount.textContent = "";
        channelMemberList.replaceChildren(Object.assign(document.createElement("li"), { textContent: "Lastar …" }));
        if (!sendCommand("list_channel_users", { channel_id: channelId })) {
          showChannelMemberLoadError(channelId, "Ikkje tilkopla enno. Vent litt og prøv igjen.");
        }
      }

      function openChannelDetails(editDescription = false) {
        const channel = knownChannels.find((item) => item.id === activeChannelId);
        if (!channel) return;
        channelDetailsDialog.dataset.channelId = channel.id;
        clearGrafanaIntegrationSecret();
        channelMemberSearch.value = "";
        channelMemberAdd.hidden = !["owner", "moderator"].includes(channel.role);
        channelGrafanaIntegration.hidden = channel.is_direct || !["owner", "moderator"].includes(channel.role);
        channelMemberStatus.textContent = "";
        refreshChannelMemberOptions(channel.id);
        if (channel.circle_id) sendCommand("list_circle_users", { circle_id: channel.circle_id });
        channelDescriptionForm.hidden = channel.role !== "owner";
        channelDescriptionInput.value = channel.description || "";
        channelDescriptionStatus.textContent = "";
        channelDetailsDialog.showModal();
        requestChannelMembers(channel.id);
        if (editDescription && channel.role === "owner") channelDescriptionInput.focus();
      }

      function renderServerEvent(event: WireEvent) {
        if (event.protocol !== "sproyt.chat.v1") {
          pushSystem("Serveren svarte med ein ukjend protokoll.");
          return;
        }
        if (event.type === "pong") return;
        // Everything below may show an error to people. Keep the server wording for the log only.
        const serverWording = event.type === "error" ? event.payload.message : "";
        if (event.type === "error") event = { ...event, payload: { ...event.payload, message: serverMessage(serverWording) } };
        // These are private list replies, never unsolicited broadcasts. The
        // initial bootstrap is bound to generation zero before the first hello.
        if (event.type === "mentions_listed" && !currentInboxRead(event.request_id, latestMentionListTicket)) return;
        if (event.type === "tasks_listed" && !currentInboxRead(event.request_id, latestTaskListTicket)) return;
        let inboxReadFailed = false;
        const creationIntent = event.request_id ? creationIntents.get(event.request_id) : undefined;
        const requestedCreation = event.request_id ? pendingCommands.get(event.request_id) : undefined;
        if (event.type === "circle_created" || event.type === "channel_created"
          || (event.type === "error" && (requestedCreation === "create_circle" || requestedCreation === "create_channel"))) {
          if (event.request_id) creationIntents.delete(event.request_id);
          // Creation replies are private command results, including the automatic
          // Prat step. Never let an old account/connection populate this account.
          if (!creationIntent || !creationIntent.owner || creationIntent.owner !== currentParticipantId
            || creationIntent.generation !== accountGeneration || creationIntent.connectionGeneration !== communityRequests.generation
            || (event.type === "circle_created" && creationIntent.command !== "create_circle")
            || (event.type === "channel_created" && creationIntent.command !== "create_channel")) return;
        }
        if (event.type === "error" && event.request_id) {
          directIntents.delete(event.request_id);
          if (currentInboxRead(event.request_id, latestMentionListTicket)) {
            latestMentionListTicket = null;
            mentionsError = "Omtalane kunne ikkje hentast. Prøv igjen.";
            inboxReadFailed = true;
          }
          if (currentInboxRead(event.request_id, latestTaskListTicket)) {
            latestTaskListTicket = null;
            tasksError = "Oppgåvene kunne ikkje hentast. Prøv igjen.";
            inboxReadFailed = true;
          }
          if (event.request_id === latestChannelListRequestId || event.request_id === latestCircleListRequestId)
            directoryError = "Samtalane kunne ikkje hentast. Prøv igjen.";
        }
        if (communityRequests.isRetired(event.request_id)) return;
        communityRequests.observe(event);
        const profileRequest = event.request_id ? previewProfileRequests.get(event.request_id) : undefined;
        if (profileRequest && (event.type === "error" || event.type === profileRequest.type)) {
          clearTimeout(profileRequest.timer);
          previewProfileRequests.delete(event.request_id!);
          if (event.type === "error") profileRequest.reject(new Error(event.payload.message || "Kunne ikkje lagre. Prøv igjen."));
          else profileRequest.resolve();
        }
        if (event.request_id && developmentReactionRequests.has(event.request_id)) {
          const messageId = developmentReactionRequests.get(event.request_id)!;
          developmentReactionRequests.delete(event.request_id);
          if (event.type === "error") developmentReactionErrors.set(messageId, event.payload.message);
          else developmentReactionErrors.delete(messageId);
        }
        const previewInboxRequest = event.request_id ? previewInboxRequests.get(event.request_id) : undefined;
        if (previewInboxRequest && (event.type === "error" || event.type === previewInboxRequest.expected)) {
          clearTimeout(previewInboxRequest.timer);
          previewInboxRequests.delete(event.request_id!);
          if (event.type === "error") previewInboxRequest.reject(new Error(event.payload.message || "Handlinga feila. Prøv igjen."));
          else previewInboxRequest.resolve();
        }
        if (inboxReadFailed) { refreshDevelopmentPreview(); return; }
        const {
          requestedCommand, pendingInvitation, inspectedInvitationToken, invitationRecipient,
          circleInvitationRecipient, circleShareInvitation, directInvitationMessage,
          directCircleInvitation, directPeerUserId, directPersonUserId
        } = pendingRequests.correlate(event.request_id);

        if (event.type === "hello") {
          const changedUser = currentParticipantId !== null && currentParticipantId !== event.payload.participant_id;
          if (changedUser) { persistActiveDraft(); persistThreadDraft(); }
          const firstIdentity = currentParticipantId === null;
          const anonymousGeneration = communityRequests.generation;
          currentParticipantId = event.payload.participant_id;
          communityRequests.bindOwner(currentParticipantId);
          // The first hello names the account this connection already had. A
          // creation sent just before it still belongs here; without this its
          // reply is dropped and the dialog waits for ever. A changed account
          // clears every intent below.
          if (firstIdentity) for (const intent of creationIntents.values()) {
            if (intent.owner !== null || intent.connectionGeneration !== anonymousGeneration) continue;
            intent.owner = currentParticipantId;
            intent.connectionGeneration = communityRequests.generation;
          }
          navigation.bindOwner(currentParticipantId);
          syncRenderedNavigation();
          viewHistory.bindOwner(currentParticipantId);
          favoriteCircles.bindOwner(currentParticipantId);
          // Ask before the first picker opens, so a new device shows this account's own emojis at once.
          personalEmoji.refresh();
          if (changedUser) {
            accountGeneration++;
            directIntents.clear();
            creationIntents.clear();
            directoryChannelsLoaded = false; directoryCirclesLoaded = false; directoryError = "";
            resetInboxReadStatus(); knownMentions = []; knownTasks = [];
            renderPrimaryNavigation(); renderMentionInbox(); renderTaskInbox();
            viewFocus.clear();
            deliveryDirectRequests.clear();
            managementTarget = null; pendingViewTarget = null; pendingMessageLink = null;
            pendingThreadRevealMessageId = null; developmentThreadLoad = null;
            pendingMedia = []; channelUploads.clear();
            composerScopeGeneration++; threadScopeGeneration++;
            channelComposer.draft = ""; threadComposerStates.clear();
            if (directActivityRefreshTimer !== null) clearTimeout(directActivityRefreshTimer);
            directActivityRefreshTimer = null;
            knownChannels = []; knownCircles.clear(); knownUsers = [];
            knownCircleUsers.clear(); knownChannelUsers.clear();
            timeline.length = 0; threadReplies.clear(); threadRoots.clear(); resetThreadSummaries(); visibleRead = createVisibleReadPolicy(); activeThreadRootId = null;
            shares.clear();
            pendingMessages.clear(); uncertainMessages.clear(); pendingThreadReplies.clear(); uncertainThreadReplies.clear(); retriedUncertainRequests.clear();
            sendCommand("list_my_channels"); sendCommand("list_my_circles"); sendCommand("list_users");
            sendCommand("list_mentions"); sendCommand("list_tasks");
          }
          // The separate share inbox must remain readable even if the message
          // journal fails to open. Replay still waits for both recoveries.
          const receivedSharesReady = shares.refresh();
          durableJournalReady = Promise.allSettled([durableOutbox.setUser(currentParticipantId), receivedSharesReady]).then(([journal, receipts]) => {
            if (journal.status === "rejected") throw journal.reason;
            if (receipts.status === "rejected") throw receipts.reason;
            return journal.value;
          }).catch(() => {
            setConnectionStatus("Mellombels meldingslagring er ikkje tilgjengeleg. Nye meldingar kan bli sende, men kan ikkje gjenopprettast etter app-avslutting.");
            return [];
          });
          const ordinal = event.payload.signup_ordinal;
          signupBadge.hidden = ordinal === null;
          signupBadge.textContent = ordinal === null ? "" : `✨ Sprøyt #${ordinal}`;
          signupBadge.setAttribute("aria-label", ordinal === null ? "" : `Du var nummer ${ordinal} på Sprøyt`);
          signupBadge.title = ordinal === null ? "" : `Du var nummer ${ordinal} på Sprøyt`;
          return;
        }

        if (event.type === "users_listed") {
          knownUsers = event.payload.users;
          watchStatusExpiry();
          renderKnownUsers();
          if (knownChannels.length > 0) renderChannels();
          renderConversationIdentity();
          refreshVisibleProfileStatuses();
          updateMentionSuggestions();
          return;
        }

        if (event.type === "circle_users_listed") {
          knownCircleUsers.set(event.payload.circle_id, event.payload.users);
          const memberChannel = knownChannels.find((channel) => channel.id === channelDetailsDialog.dataset.channelId);
          if (channelDetailsDialog.open && memberChannel?.circle_id === event.payload.circle_id) {
            refreshChannelMemberOptions(memberChannel.id);
          }
          if (circleInviteDialog.open && circleInviteDialog.dataset.circleId === event.payload.circle_id) {
            circleInviteStatus.textContent = "";
            renderCircleInviteUsers();
          }
          updateMentionSuggestions();
          return;
        }

        if (event.type === "channel_users_listed") {
          knownChannelUsers.set(event.payload.channel_id, event.payload.users);
          if (channelDetailsDialog.open && channelDetailsDialog.dataset.channelId === event.payload.channel_id) {
            renderChannelMembers(event.payload.channel_id);
          }
          return;
        }

        if (event.type === "channel_description_updated") {
          const channel = knownChannels.find((item) => item.id === event.payload.channel_id);
          if (channel) channel.description = event.payload.description;
          channelDescriptionStatus.textContent = "Omtalen er lagra.";
          renderConversationIdentity();
          return;
        }

        if (event.type === "status_updated" || event.type === "profile_updated") {
          knownUsers = [event.payload.profile, ...knownUsers.filter((user) => user.id !== event.payload.profile.id)];
          watchStatusExpiry();
          for (const [circleId, users] of knownCircleUsers) {
            if (users.some((user) => user.id === event.payload.profile.id)) {
              knownCircleUsers.set(circleId, [event.payload.profile, ...users.filter((user) => user.id !== event.payload.profile.id)]);
            }
          }
          for (const [channelId, users] of knownChannelUsers) {
            if (users.some((user) => user.id === event.payload.profile.id)) {
              knownChannelUsers.set(channelId, [event.payload.profile, ...users.filter((user) => user.id !== event.payload.profile.id)]);
            }
          }
          if (event.payload.profile.id === currentParticipantId) {
            if (event.type === "status_updated") statusDraft.dirty = false;
            if (event.type === "profile_updated") {
              profileDisplayNameDirty = false;
              profileDisplayName.value = event.payload.profile.display_name;
              finishPendingProfileUpdate("", event.request_id);
            }
          }
          renderKnownUsers();
          renderConversationIdentity();
          refreshVisibleProfileStatuses(event.payload.profile.id);
          if (event.type === "status_updated" && event.payload.profile.id === currentParticipantId) {
            const statusEditor = document.querySelector("#status-editor");
            if (statusEditor instanceof HTMLDetailsElement) statusEditor.open = false;
          }
          return;
        }

        if (event.type === "mentions_listed") {
          latestMentionListTicket = null; mentionsReady = true; mentionsError = "";
          knownMentions = event.payload.mentions;
          renderPrimaryNavigation();
          renderMentionInbox();
          if (developmentPreviewActive) refreshDevelopmentPreview();
          return;
        }

        if (event.type === "mention_read") {
          const mention = knownMentions.find((item) => item.message.id === event.payload.message_id);
          if (mention) mention.read = true;
          renderPrimaryNavigation();
          renderMentionInbox();
          if (developmentPreviewActive) refreshDevelopmentPreview();
          return;
        }

        if (event.type === "tasks_listed") {
          latestTaskListTicket = null; tasksReady = true; tasksError = "";
          knownTasks = event.payload.tasks;
          renderPrimaryNavigation();
          renderTaskInbox();
          if (developmentPreviewActive) refreshDevelopmentPreview();
          return;
        }

        if (event.type === "task_created") {
          knownTasks = [event.payload.task, ...knownTasks.filter((task) => task.id !== event.payload.task.id)];
          renderPrimaryNavigation();
          if (developmentPreviewActive) {
            refreshDevelopmentPreview();
            return;
          }
          showInbox("tasks");
          return;
        }

        if (event.type === "task_updated") {
          knownTasks = knownTasks.map((task) => task.id === event.payload.task.id ? event.payload.task : task);
          renderPrimaryNavigation();
          renderTaskInbox();
          if (developmentPreviewActive) refreshDevelopmentPreview();
          return;
        }

        if (event.type === "circles_listed") {
          if (event.request_id !== latestCircleListRequestId) return;
          latestCircleListRequestId = null;
          directoryCirclesLoaded = true; if (directoryChannelsLoaded) directoryError = "";
          knownCircles.clear();
          circleSelect.replaceChildren(new Option("Ingen", ""));
          event.payload.circles.forEach(([circle, role]) => {
            knownCircles.set(circle.id, { ...circle, role });
            circleSelect.add(new Option(`${circle.name} (${role})`, circle.id));
          });
          const restoredCircle = restoreActiveCircle();
          if (restoredCircle) sendCommand("list_joinable_channels", { circle_id: restoredCircle });
          updateOnboardingButtons();
          renderChannels();
          refreshVisibleInvitationCards();
          return;
        }
        if (event.type === "circle_created") {
          if (!creationIntent) return;
          const createdByThisDialog = event.request_id !== undefined && event.request_id === pendingCircleCreationRequestId;
          if (createdByThisDialog) {
            pendingCircleCreationRequestId = null;
            createCircleForm.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = false;
          }
          knownCircles.set(event.payload.circle.id, { ...event.payload.circle, role: "owner" });
          circleSelect.add(new Option(`${event.payload.circle.name} (owner)`, event.payload.circle.id));
          if (creationIntent.navigation === directNavigationEpoch) {
            circleSelect.value = event.payload.circle.id;
            setActiveCircle(event.payload.circle.id);
          }
          pushSystem(`Vennekretsen ${event.payload.circle.name} er oppretta.`);
          onboardingNotice.textContent = `${event.payload.circle.name} er klar. No kan du invitere vener.`;
          if (createdByThisDialog) {
            circleName.value = "";
            createCircleName.value = "";
            if (createCircleDialog.open) createCircleDialog.close();
          }
          updateOnboardingButtons();
          const pratRequestId = sendCommand("create_channel", {
            slug: scopedCircleChannelSlug(event.payload.circle.id, "prat"), name: "Prat", kind: "private", circle_id: event.payload.circle.id
          });
          // Preserve the original user intent: dispatching this required second
          // step must not grant it permission to override intervening navigation.
          if (pratRequestId) creationIntents.set(pratRequestId, { ...creationIntent, command: "create_channel" });
          return;
        }
        if (event.type === "circle_member_role_changed") { sendCommand("list_my_circles"); return; }
        if (event.type === "circles_changed") {
          sendCommand("list_my_channels");
          sendCommand("list_my_circles");
          return;
        }
        if (event.type === "circle_renamed") {
          const existing = knownCircles.get(event.payload.circle.id);
          if (existing) knownCircles.set(existing.id, { ...existing, ...event.payload.circle });
          sendCommand("list_my_circles");
          renderChannels();
          return;
        }
        if (event.type === "circle_deleted") {
          const deletedCircleId = event.payload.circle_id;
          forgetCircleChannel(deletedCircleId);
          const activeChannel = knownChannels.find((channel) => channel.id === activeChannelId);
          if (activeChannel?.circle_id === deletedCircleId) {
            navigation.clearActiveChannel(activeChannelId);
            syncRenderedNavigation();
            connectionSupervisor.clearSubscribedChannel();
          }
          clearActiveCircle(deletedCircleId);
          sendCommand("list_my_circles");
          sendCommand("list_my_channels");
          pushSystem("Vennekretsen og den tilhøyrande historikken er sletta.");
          return;
        }
        if (event.type === "circle_left") {
          const departedCircleId = event.payload.circle_id;
          forgetCircleChannel(departedCircleId);
          if (circleChannelDialog.open) circleChannelDialog.close();
          knownCircles.delete(departedCircleId);
          knownChannels = knownChannels.filter((channel) => channel.circle_id !== departedCircleId);
          clearActiveCircle(departedCircleId);
          if (activeChannelId && !knownChannels.some((channel) => channel.id === activeChannelId)) {
            navigation.clearActiveChannel(activeChannelId);
            syncRenderedNavigation();
            connectionSupervisor.clearSubscribedChannel();
          }
          onboardingNotice.textContent = "Du har forlate vennekretsen.";
          sendCommand("list_my_circles");
          sendCommand("list_my_channels");
          return;
        }
        if (event.type === "circle_invitation_created") {
          invitationToken.value = `${window.location.origin}/?invite=${encodeURIComponent(event.payload.invitation.token)}`;
          copyInvitation.hidden = false;
          onboardingNotice.textContent = "Invitasjonslenkja er klar. Kopier og send henne til venen din.";
          updateOnboardingButtons();
          return;
        }
        if (event.type === "invitation_created") {
          if (circleInvitationRecipient) {
            const key = circleInvitePersonKey(circleInvitationRecipient.circleId, circleInvitationRecipient.userId);
            circleInvitePersonStatuses.set(key, "Opnar direktemeldinga …");
            const directRequestId = openDirectChannel(circleInvitationRecipient.userId);
            if (directRequestId) {
              pendingDirectInvitationMessages.set(directRequestId, `[[invite:${event.payload.invitation.token}]]`);
              pendingCircleDirectInvitations.set(directRequestId, circleInvitationRecipient);
            } else {
              circleInvitePersonStatuses.set(key, "Sprøyt er ikkje tilkopla. Prøv igjen.");
            }
            if (circleInviteDialog.open && circleInviteDialog.dataset.circleId === circleInvitationRecipient.circleId) renderCircleInviteUsers();
            return;
          }
          if (circleShareInvitation) {
            if (circleInviteDialog.dataset.circleId === circleShareInvitation) {
              circleInviteLink.value = `${window.location.origin}/?invite=${encodeURIComponent(event.payload.invitation.token)}`;
              circleInviteLinkActions.hidden = false;
              createCircleShareLink.disabled = false;
              createCircleShareLink.textContent = "Lag ny lenkje";
              circleInviteStatus.textContent = "Invitasjonslenkja er klar. Del eller kopier henne.";
            }
            return;
          }
          if (invitationRecipient) {
            const directRequestId = openDirectChannel(invitationRecipient);
            if (directRequestId) {
              pendingDirectInvitationMessages.set(directRequestId, `[[invite:${event.payload.invitation.token}]]`);
              channelMemberStatus.textContent = "Opnar direktemeldinga …";
            }
            return;
          }
          invitationToken.value = `[[invite:${event.payload.invitation.token}]]`;
          copyInvitation.hidden = false;
          onboardingNotice.textContent = "Invitasjonsmeldinga er klar. Kopier henne inn i ein samtale.";
          updateOnboardingButtons();
          return;
        }
        if (event.type === "invitation_inspected" || event.type === "invitation_declined") {
          if (event.type === "invitation_inspected" && refreshInvalidatedInvitationInspection(event.payload.token)) return;
          if (event.type === "invitation_declined") invitationCards.update(event.payload.token, { pending: undefined, error: undefined });
          invitationInspectionCache.set(event.payload.token, { status: "resolved", invitation: { ...event.payload.invitation, response: event.payload.invitation.response ?? undefined } });
          updateInvitationCards(event.payload.token, event.payload.invitation);
          return;
        }
        if (event.type === "invitation_accepted") {
          markInvitationAccepted(event.payload.token);
          onboardingNotice.textContent = "Du er med i vennekretsen. Samtalane blir lasta inn no.";
          invitationToken.value = "";
          copyInvitation.hidden = true;
          sendCommand("list_my_circles");
          sendCommand("list_my_channels");
          pendingInvitationChannel = event.payload.invitation.channel.id;
          pendingReferenceJoin = null;
          return;
        }
        if (event.type === "circle_invitation_accepted") {
          if (pendingInvitation) markInvitationAccepted(pendingInvitation.token);
          onboardingNotice.textContent = "Du er med i vennekretsen. Samtalane blir lasta inn no.";
          invitationToken.value = "";
          copyInvitation.hidden = true;
          const cleanUrl = new URL(window.location.href);
          cleanUrl.searchParams.delete("invite");
          window.history.replaceState(window.history.state, "", cleanUrl);
          sendCommand("list_my_circles");
          sendCommand("list_my_channels");
          return;
        }

        if (event.type === "channels_listed") {
          if (event.request_id !== latestChannelListRequestId) return;
          latestChannelListRequestId = null;
          directoryChannelsLoaded = true; if (directoryCirclesLoaded) directoryError = "";
          knownChannels = event.payload.channels.map(channel => {
            const previous = knownChannels.find(item => item.id === channel.id);
            return { ...channel,
              latest_incoming_root_sequence: previous && previous.latest_sequence > channel.latest_sequence
                ? Math.max(previous.latest_incoming_root_sequence ?? 0, channel.latest_incoming_root_sequence ?? 0) : channel.latest_incoming_root_sequence,
              has_unread_thread_replies: previous && previous.latest_sequence > channel.latest_sequence ? previous.has_unread_thread_replies : channel.has_unread_thread_replies,
              latest_excerpt: previous && previous.latest_sequence > channel.latest_sequence ? previous.latest_excerpt : channel.latest_excerpt,
              direct_activity: previous && previous.latest_sequence > channel.latest_sequence && previous.direct_activity
                ? { ...(channel.direct_activity ?? previous.direct_activity), last_message_at: previous.direct_activity.last_message_at }
                : channel.direct_activity,
              last_read_sequence: Math.max(channel.last_read_sequence, previous?.last_read_sequence ?? 0),
              latest_sequence: Math.max(channel.latest_sequence, previous?.latest_sequence ?? 0) };
          });
          renderChannels();
          renderConversationIdentity();
          updateAgentAccessControls();
          const requested = knownChannels.find((channel) => channel.slug === requestedChannelSlug);
          const current = knownChannels.find((channel) => channel.id === activeChannelId);
          const restored = knownChannels.find((channel) => channel.id === restoredChannelId);
          // Reconnects (including silent OIDC refresh) must keep the active
          // conversation. The requested slug is only a startup fallback.
          if (pendingReferenceJoin && !pendingReferenceJoin()) {
            pendingInvitationChannel = null;
            pendingReferenceJoin = null;
          }
          const invited = knownChannels.find((channel) => channel.id === pendingInvitationChannel);
          const next = invited || current || restored || requested || knownChannels[0];
          if (invited) { pendingInvitationChannel = null; pendingReferenceJoin = null; }
          if (pendingViewTarget && !invited) {
            const target = pendingViewTarget; pendingViewTarget = null;
            // Settings/inbox URLs may still retain a conversation underneath.
            if (target.kind === "management" && next && !(target.page.kind === "community" && target.page.destination.kind === "channel-threads"))
              quietlyNavigate(() => selectChannel(next));
            const resumed = viewHistory.getSnapshot().target !== null && viewHistory.getSnapshot().positions.length > 0;
            viewHistory.navigate(target, "replace"); applyView(target, resumed);
            return;
          }
          // Membership refresh is data arrival, not a new navigation intent.
          const currentView = viewHistory.getSnapshot().target;
          if (!invited && currentView && currentView.kind !== "conversation") return;
          if (next && next.id !== activeChannelId) selectChannel(next);
          return;
        }

        if (event.type === "channel_created") {
          if (!creationIntent) return;
          const createdByThisDialog = event.request_id !== undefined && event.request_id === pendingManagedChannelRequestId;
          if (createdByThisDialog) {
            pendingManagedChannelRequestId = null;
            createManagedChannel.disabled = false;
            circleChannelCreateStatus.textContent = "";
          }
          const channel = channelFromBase(event.payload.channel, "owner");
          knownChannels.push(channel);
          renderChannels();
          if (creationIntent.navigation === directNavigationEpoch) selectChannel(channel);
          if (createdByThisDialog) {
            managedChannelName.value = "";
            if (circleChannelDialog.open) circleChannelDialog.close();
          }
          onboardingNotice.textContent = `Kanalen ${event.payload.channel.name} er klar.`;
          updateOnboardingButtons();
          if (circleSelect.value) sendCommand("list_joinable_channels", { circle_id: circleSelect.value });
          return;
        }

        if (event.type === "joinable_channels_listed") {
          const channels = event.payload.channels.map((item) => channelFromBase(item.channel, "member", item.description));
          if (!developmentPreviewActive && managedCircleId && channels.every((channel) => channel.circle_id === managedCircleId)) {
            renderManagedJoinableChannels(channels);
          }
          updateOnboardingButtons();
          return;
        }

        if (event.type === "membership_joined") {
          const referenceJoin = event.request_id ? referenceJoinIntents.get(event.request_id) : undefined;
          if (!referenceJoin || referenceJoin()) {
            pendingInvitationChannel = event.payload.membership.channel_id;
            pendingReferenceJoin = referenceJoin ?? null;
          }
          if (circleChannelDialog.open) circleChannelDialog.close();
          sendCommand("list_my_channels");
          if (circleSelect.value) sendCommand("list_joinable_channels", { circle_id: circleSelect.value });
          return;
        }

        if (event.type === "membership_left") {
          if (event.payload.channel_id === activeChannelId) {
            navigation.clearActiveChannel(activeChannelId);
            syncRenderedNavigation();
            connectionSupervisor.clearSubscribedChannel();
          }
          onboardingNotice.textContent = "Du har forlate kanalen. Du kan bli med igjen dersom han er open.";
          sendCommand("list_my_channels");
          if (circleSelect.value) sendCommand("list_joinable_channels", { circle_id: circleSelect.value });
          return;
        }

        if (event.type === "channel_member_added") {
          channelMemberStatus.textContent = "Brukaren er lagd til i kanalen.";
          channelMember.value = "";
          if (channelDetailsDialog.open && channelDetailsDialog.dataset.channelId === event.payload.membership.channel_id) {
            sendCommand("list_channel_users", { channel_id: event.payload.membership.channel_id });
          }
          updateOnboardingButtons();
          return;
        }

        if (event.type === "direct_channel_opened" || event.type === "direct_channel_expanded") {
          const intent = event.request_id ? directIntents.get(event.request_id) : undefined;
          if (event.request_id) directIntents.delete(event.request_id);
          if (!intent || intent.owner !== currentParticipantId || intent.generation !== accountGeneration) return;
          let channel = knownChannels.find((item) => item.id === event.payload.channel.id);
          if (!channel) {
            channel = channelFromBase(event.payload.channel, "member", "", event.type === "direct_channel_opened" ? directPeerUserId ?? null : null, true);
            knownChannels.push(channel);
          }
          renderChannels();
          if (event.type === "direct_channel_opened" && directPersonUserId) {
            peopleDirectStatuses.delete(directPersonUserId);
            channelDetailsDialog.close();
          }
          if (event.type === "direct_channel_opened") {
            directMessageStatus.textContent = "";
            directMessageDialog.close();
          }
          // Opening a delivery channel for an invitation is not user navigation.
          const deliveryOnly = event.request_id ? deliveryDirectRequests.delete(event.request_id) : false;
          if (!directInvitationMessage && !deliveryOnly && intent.navigation === directNavigationEpoch) selectChannel(channel);
          if (event.type === "direct_channel_opened" && directInvitationMessage) {
            const messageRequestId = sendCommand("send_message", { channel_id: channel.id, body: directInvitationMessage });
            if (directCircleInvitation) {
              const key = circleInvitePersonKey(directCircleInvitation.circleId, directCircleInvitation.userId);
              circleInvitePersonStatuses.set(key, messageRequestId ? "Sendt i DM" : "Kunne ikkje sende invitasjonen. Prøv igjen.");
              if (circleInviteDialog.open) {
                if (messageRequestId) circleInviteDialog.close();
                else renderCircleInviteUsers();
              }
            } else {
              channelDetailsDialog.close();
            }
          }
          sendCommand("list_my_channels");
          return;
        }

        if (event.type === "subscription_started") {
          if (event.payload.channel_id !== activeChannelId) {
            sendCommand("unsubscribe_channel", { channel_id: event.payload.channel_id });
            return;
          }
          if (event.request_id !== latestSubscriptionRequestId) return;
          latestSubscriptionRequestId = null;
          // A fresh authoritative subscription can follow an offline period or
          // transport handoff during which root edits were not observed.
          threadPreviewGeneration++;
          threadSummaryReady = false;
          connectionSupervisor.setSubscribedChannel(event.payload.channel_id);
          // Direct-message mentions offer expansion only after the actual
          // membership is known, including after reload/reconnection.
          if (knownChannels.find(channel => channel.id === event.payload.channel_id)?.is_direct) {
            sendCommand("list_channel_users", { channel_id: event.payload.channel_id });
          }
          setConnectionStatus(connectionSupervisor.snapshot().transport === "sse" ? "Tilkopla via reserve" : "Tilkopla");
          renderConversationIdentity();
          event.payload.history.forEach(message => appendTimelineMessage(message));
          reconcileUncertainDeliveries(event.payload.channel_id, event.payload.history);
          requestThreadSummaries(event.payload.channel_id);
          const page = historyPage(event.payload.history, historyPageSize);
          // A reconnect returns the latest page. Retain a cursor already advanced
          // through older pages, rather than skipping back across loaded history.
          if (historyBefore === null || (page.before !== null && page.before < historyBefore)) {
            historyBefore = page.before;
            historyHasMore = page.hasMore;
          }
          finishHistoryLoad();
          bodyInput.disabled = false;
          sendButton.disabled = false;
          attachMediaButton.disabled = false;
          messageEmojiPicker.setAttribute("aria-disabled", "false");
          syncComposerState();
          setConnected(true, connectionSupervisor.snapshot().transport === "sse" ? "Tilkopla via reserve" : "Tilkopla");
          // A journal entry is replayed only after both identity (hello) and
          // this channel subscription exist.  It retains the same request id.
          void durableJournalReady.then(() => replayDurableSends(event.payload.channel_id));
          renderChannels();
          const scrollOffset = reconnectScrollOffset;
          reconnectScrollOffset = null;
          const revealed = seekPendingMessageLink();
          renderTimeline({ forceBottom: !revealed && (scrollOffset === null || scrollOffset < 80) });
          if (developmentPreviewActive && scrollOffset !== null && scrollOffset >= 80) restoreConversationScrollOffset(scrollOffset);
          if (!revealed && !messageLinkHistoryRequestId && !timeline.some(item => item.type === "message") && historyHasMore) loadOlderHistory();
          updateAgentAccessControls();
          return;
        }

        if (event.type === "subscription_ended") {
          if (event.payload.channel_id === connectionSupervisor.snapshot().subscribedChannelId) {
            connectionSupervisor.clearSubscribedChannel(event.payload.channel_id);
            setConnected(connectionSupervisor.snapshot().connected, "Koplar til samtalen …");
          }
          return;
        }

        if (event.type === "channel_reactions_listed") {
          const snapshot = reactionSnapshot;
          if (snapshot && snapshot.requestId === event.request_id && snapshot.channelId === activeChannelId
            && event.payload.channel_id === activeChannelId) {
            reactionSnapshot = null;
            // A live update may have arrived after the server read this list.
            // Never erase it with an older snapshot; reconcile with a new read.
            if (snapshot.dirty) { requestReactionSnapshot(snapshot.channelId); return; }
            replaceChannelReactions(event.payload.reactions);
            renderTimeline({ preserveScroll: true });
          }
          return;
        }

        if (event.type === "message_reaction_changed") {
          if (event.payload.change.channel_id === activeChannelId) {
            applyReactionChange(event.payload.change);
            if (!patchMessageReactions(event.payload.change.message_id)) {
              renderTimeline({ preserveScroll: true });
            }
          }
          return;
        }

        if (event.type === "thread_summaries_listed") {
          if (event.payload.channel_id !== activeChannelId) return;
          const result = threadSummaryState.receiveList(event.request_id, event.payload.summaries,
            rootId => threadReplies.get(rootId) ?? [], currentParticipantId);
          if (result === "ignored") return;
          clearThreadSummaryTimer(); threadSummaryRequestId = null; threadSummaryLoading = false;
          if (result === "retry") { requestThreadSummaries(event.payload.channel_id); return; }
          threadSummaryReady = true; threadSummaryError = "";
          updateDirectoryThreadUnread();
          renderTimeline({ preserveScroll: true });
          return;
        }

        if (event.type === "thread_loaded") {
          if (developmentThreadLoad?.requestId !== event.request_id) return;
          if (developmentThreadLoad?.rootId === event.payload.root_message_id) developmentThreadLoad.loading = false;
          const root = event.payload.messages.find((message) => message.id === event.payload.root_message_id);
          const loadedReplies = event.payload.messages.filter((message) => message.parent_message_id === event.payload.root_message_id);
          // The load can finish after a live event. Preserve those replies and
          // locally observed tombstones rather than restoring stale content.
          const repliesById = new Map(loadedReplies.map(message => [message.id, message]));
          for (const existing of threadReplies.get(event.payload.root_message_id) ?? []) {
            if (!repliesById.has(existing.id) || existing.deleted_at) repliesById.set(existing.id, existing);
          }
          const replies = [...repliesById.values()].sort((a, b) => a.sequence - b.sequence);
          if (root) threadRoots.set(event.payload.root_message_id, root);
          threadReplies.set(event.payload.root_message_id, replies);
          const threadChannelId = root?.channel_id ?? replies[0]?.channel_id;
          if (threadChannelId) reconcileUncertainDeliveries(threadChannelId, event.payload.messages);
          if (activeThreadRootId === event.payload.root_message_id) {
            if (pendingThreadRevealMessageId && event.payload.messages.some(message => message.id === pendingThreadRevealMessageId)) {
              const target = event.payload.messages.find(message => message.id === pendingThreadRevealMessageId)!;
              if (target.deleted_at) {
                setConnectionStatus("Meldinga frå lenkja er sletta.");
                developmentThreadRevealMessageId = event.payload.messages.find(message => !message.deleted_at && message.sequence >= target.sequence)?.id ?? root?.id ?? null;
              } else developmentThreadRevealMessageId = pendingThreadRevealMessageId;
              pendingThreadRevealMessageId = null;
            }
            renderThread();
          }
          renderTimeline({ preserveScroll: true });
          return;
        }

        if (event.type === "thread_read_updated") {
          const result = threadSummaryState.receiveRead(event.request_id, event.payload.summary,
            threadReplies.get(event.payload.summary.root_message_id) ?? [], currentParticipantId);
          if (result === "ignored") return;
          visibleRead.complete(event.request_id);
          if (result === "stale") return;
          if (result === "retry") { threadSummaryReady = false; requestThreadSummaries(); return; }
          updateDirectoryThreadUnread();
          renderTimeline({ preserveScroll: true });
          return;
        }

        if (event.type === "chat") {
          const chatEvent = event.payload.event;
          channelTyping.receive(chatEvent);
          if (chatEvent.type === "participant_typing") return;
          if (chatEvent.type === "channel_created") {
            // Membership was committed atomically with the private group, so a
            // normal list refresh is enough to reveal it without switching the
            // recipient away from the conversation they are reading.
            sendCommand("list_my_channels");
          } else if (chatEvent.type === "read_marker_updated" && chatEvent.user_id === currentParticipantId) {
            const channel = knownChannels.find(item => item.id === chatEvent.channel_id);
            if (channel) channel.last_read_sequence = Math.max(channel.last_read_sequence, chatEvent.sequence);
            visibleRead.confirm(`channel:${chatEvent.channel_id}`, chatEvent.sequence);
            renderChannels();
          } else if (chatEvent.type === "message_accepted") {
            updateLatestSequence(chatEvent.message);
            updateDirectActivity(chatEvent.message);
            if (chatEvent.message.channel_id === activeChannelId) {
              const revealOwnMessage = pendingMessageToReveal(chatEvent.message);
              appendTimelineMessage(chatEvent.message, true);
              renderTimeline({ revealMessageId: revealOwnMessage ? chatEvent.message.id : null });
            } else {
              renderChannels();
            }
          } else if (chatEvent.type === "message_edited") {
            refreshEditedExcerpt(chatEvent.message);
            if (chatEvent.message.channel_id === activeChannelId) {
              replaceTimelineMessage(chatEvent.message);
              if (!chatEvent.message.parent_message_id) threadPreviewGeneration++;
              renderTimeline({ preserveScroll: true });
            }
          } else if (chatEvent.type === "message_deleted") {
            refreshEditedExcerpt(chatEvent.message);
            updateDirectActivity(chatEvent.message);
            messageReactions.delete(chatEvent.message.id);
            if (chatEvent.message.channel_id === activeChannelId) {
              replaceTimelineMessage(chatEvent.message);
              if (!chatEvent.message.parent_message_id) threadPreviewGeneration++;
              if (chatEvent.message.parent_message_id) { threadSummaryState.deleteReply(chatEvent.message); threadSummaryReady = false; requestThreadSummaries(); }
              renderTimeline({ preserveScroll: true });
            }
          } else if (chatEvent.type === "message_reaction_changed") {
            if (chatEvent.change.channel_id === activeChannelId) {
              applyReactionChange(chatEvent.change);
              if (!patchMessageReactions(chatEvent.change.message_id)) {
                renderTimeline({ preserveScroll: true });
              }
            }
          }
          return;
        }

        if (event.type === "message_accepted") {
          updateLatestSequence(event.payload.message);
          updateDirectActivity(event.payload.message);
          if (event.payload.message.channel_id === activeChannelId) {
            const revealOwnMessage = pendingMessageToReveal(event.payload.message, event.request_id);
            appendTimelineMessage(event.payload.message, true);
              renderTimeline({ revealMessageId: revealOwnMessage ? event.payload.message.id : null });
          } else {
            renderChannels();
          }
          finishPendingMessage(event.request_id, event.payload.message);
          finishPendingThreadReply(event.request_id, event.payload.message);
          return;
        }

        if (event.type === "message_edited") {
          refreshEditedExcerpt(event.payload.message);
          if (event.payload.message.channel_id === activeChannelId) {
            replaceTimelineMessage(event.payload.message);
            if (!event.payload.message.parent_message_id) threadPreviewGeneration++;
            renderTimeline({ preserveScroll: true });
          }
          return;
        }

        if (event.type === "message_deleted") {
          refreshEditedExcerpt(event.payload.message);
          updateDirectActivity(event.payload.message);
          messageReactions.delete(event.payload.message.id);
          if (event.payload.message.channel_id === activeChannelId) {
            replaceTimelineMessage(event.payload.message);
            if (!event.payload.message.parent_message_id) threadPreviewGeneration++;
            if (event.payload.message.parent_message_id) { threadSummaryState.deleteReply(event.payload.message); threadSummaryReady = false; requestThreadSummaries(); }
            renderTimeline({ preserveScroll: true });
          }
          return;
        }

        if (event.type === "lagged") {
          pushSystem(`Klienten låg etter og hoppa over ${event.payload.skipped} event; lastar inn att.`);
          catchUpTargets.set(event.payload.channel_id, event.payload.latest_known_sequence);
          sendCommand("load_recent_messages", {
            channel_id: event.payload.channel_id,
            after: event.payload.last_seen_sequence,
            limit: 200
          });
          return;
        }

        if (event.type === "messages_loaded") {
          if (messageLinkHistoryRequestIds.delete(event.request_id ?? "")) {
            if (event.request_id !== messageLinkHistoryRequestId) return;
            messageLinkHistoryRequestId = null;
            finishHistoryLoad();
            if (event.payload.channel_id !== activeChannelId) return;
            prependTimelineMessages(event.payload.messages);
            updateHistoryPage(event.payload.messages, 200);
            const revealed = seekPendingMessageLink();
            renderTimeline({ preserveScroll: !revealed,
              revealMessageId: revealed ? developmentChannelRevealMessageId : null });
            return;
          }
          const olderHistory = historyRequestIds.delete(event.request_id);
          if (olderHistory) {
            if (event.request_id !== activeHistoryRequestId || event.payload.channel_id !== activeChannelId) return;
            finishHistoryLoad();
            const page = updateHistoryPage(event.payload.messages, historyPageSize);
            prependTimelineMessages(event.payload.messages);
            const revealed = seekPendingMessageLink();
            renderTimeline({ preserveScroll: !revealed,
              revealMessageId: revealed ? developmentChannelRevealMessageId : null });
            // A page containing only replies still advances the raw cursor. Keep
            // walking until the requested root history becomes visible or ends.
            if (!revealed && !messageLinkHistoryRequestId && !page.hasRoots && historyHasMore && !historyError) loadOlderHistory();
            return;
          }
          if (event.payload.channel_id !== activeChannelId) return;
          event.payload.messages.forEach(message => appendTimelineMessage(message));
          reconcileUncertainDeliveries(event.payload.channel_id, event.payload.messages);
          renderTimeline();
          const target = catchUpTargets.get(event.payload.channel_id);
          const last = event.payload.messages.at(-1);
          if (target !== undefined && last && last.sequence < target) {
            sendCommand("load_recent_messages", {
              channel_id: event.payload.channel_id,
              after: last.sequence,
              limit: 200
            });
          } else if (target !== undefined) {
            catchUpTargets.delete(event.payload.channel_id);
          }
          return;
        }

        if (event.type === "read_marker_updated") {
          const channel = knownChannels.find((item) => item.id === event.payload.membership.channel_id);
          if (channel) channel.last_read_sequence = Math.max(channel.last_read_sequence, event.payload.membership.last_read_sequence);
          visibleRead.confirm(`channel:${event.payload.membership.channel_id}`, event.payload.membership.last_read_sequence);
          renderChannels();
          return;
        }

        if (event.type === "error") {
          if (event.request_id) {
            visibleRead.fail(event.request_id);
            failThreadSummaryRequest(event.request_id, event.payload.message || "Trådane kunne ikkje hentast. Prøv igjen.");
          }
          if (messageLinkHistoryRequestIds.delete(event.request_id ?? "")) {
            if (event.request_id !== messageLinkHistoryRequestId) return;
            messageLinkHistoryRequestId = null;
            failHistoryLoad("Kunne ikkje laste meldingane. Prøv igjen.");
            setConnectionStatus("Kunne ikkje finne meldinga frå varselet. Prøv igjen.");
            return;
          }
          if (previewInboxRequest) return;
          if (developmentPreviewActive && developmentThreadLoad && developmentThreadLoad.requestId === event.request_id) {
            developmentThreadLoad.loading = false;
            developmentThreadLoad.error = event.payload.message || "Tråden kunne ikkje lastast.";
            refreshDevelopmentPreview();
            return;
          }
          const failedHistory = historyRequestIds.delete(event.request_id);
          if (failedHistory) {
            if (event.request_id !== activeHistoryRequestId) return;
            failHistoryLoad("Kunne ikkje laste eldre meldingar. Prøv igjen.");
            console.error("Kunne ikkje laste eldre meldingar", {
              requestId: event.request_id,
              command: requestedCommand,
              code: event.payload.code,
              message: serverWording,
              channelId: activeChannelId
            });
            setConnectionStatus("Kunne ikkje laste eldre meldingar. Nyare meldingar er framleis tilgjengelege.");
            return;
          }
          if (event.request_id === historySubscriptionRequestId) {
            failHistoryLoad("Kunne ikkje laste meldingane i samtalen. Prøv igjen.");
            return;
          }
          if (requestedCommand === "send_message") {
            const message = event.payload.message;
            // A structured Error is an explicit non-delivery result. Only a
            // transport loss without an Error stays journalled/same-id.
            if (!failPendingThreadReply(event.request_id, message, true)) {
              failPendingMessage(event.request_id, message, true);
            }
            pushSystem(event.payload.message);
            return;
          }
          if (requestedCommand === "update_profile") {
            const message = event.payload.code === "validation_error"
              ? "Visningsnamnet er ikkje gyldig. Prøv eit kortare namn."
              : "Namnet kunne ikkje lagrast. Prøv igjen.";
            finishPendingProfileUpdate(message, event.request_id);
            return;
          }
          if (requestedCommand === "accept_invitation") {
            const message = event.payload.code === "not_found"
              ? "Invitasjonen finst ikkje eller er ikkje gyldig lenger. Be venen din lage ei ny lenkje."
              : event.payload.code === "permission_denied"
                ? "Du må først vere medlem i vennekretsen før du kan bli med i denne kanalen."
                : "Du kunne ikkje bli med med denne invitasjonen. Kontroller lenkja eller be om ei ny.";
            onboardingNotice.textContent = message;
            if (pendingInvitation) showInvitationError(pendingInvitation.token, message);
            return;
          }
          if (requestedCommand === "decline_invitation") {
            const message = "Invitasjonen kunne ikkje avvisast. Prøv igjen.";
            if (pendingInvitation) showInvitationError(pendingInvitation.token, message);
            return;
          }
          if (requestedCommand === "inspect_invitation") {
            if (inspectedInvitationToken && refreshInvalidatedInvitationInspection(inspectedInvitationToken)) return;
            const message = event.payload.code === "not_found"
              ? "Invitasjonen finst ikkje eller er ikkje gyldig lenger."
              : "Invitasjonen kunne ikkje hentast no.";
            if (inspectedInvitationToken) {
              invitationInspectionCache.set(inspectedInvitationToken, {
                status: event.payload.code === "not_found" ? "missing" : "failed",
                message
              });
              showInvitationError(inspectedInvitationToken, message);
            }
            return;
          }
          if (requestedCommand === "create_circle") {
            onboardingNotice.textContent = "Vennekretsen kunne ikkje opprettast. Prøv eit anna namn.";
            if (event.request_id === pendingCircleCreationRequestId) {
              pendingCircleCreationRequestId = null;
              createCircleForm.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = false;
              if (createCircleDialog.open) createCircleStatus.textContent = "Kretsen kunne ikkje lagast. Namnet er bevart – prøv igjen.";
            }
            return;
          }
          if (requestedCommand === "create_channel") {
            onboardingNotice.textContent = "Kanalen kunne ikkje opprettast. Prøv eit anna namn eller prøv igjen.";
            if (event.request_id === pendingManagedChannelRequestId) {
              pendingManagedChannelRequestId = null;
              createManagedChannel.disabled = false;
              if (circleChannelDialog.open) circleChannelCreateStatus.textContent = "Kanalen kunne ikkje lagast. Namnet er bevart – prøv igjen.";
            }
            updateOnboardingButtons();
            return;
          }
          if (requestedCommand === "update_channel_description") {
            channelDescriptionStatus.textContent = event.payload.code === "permission_denied"
              ? "Berre eigaren kan endre kanalomtalen."
              : "Kanalomtalen kunne ikkje lagrast. Prøv igjen.";
            return;
          }
          if (requestedCommand === "list_channel_users") {
            const channelId = channelDetailsDialog.dataset.channelId;
            if (channelId) showChannelMemberLoadError(channelId, "Medlemslista kunne ikkje lastast.");
            return;
          }
          if (requestedCommand === "add_channel_member") {
            channelMemberStatus.textContent = event.payload.code === "permission_denied"
              ? "Brukaren må vere medlem av kretsen, og du må ha tilgang til å leggje til medlemmer."
              : "Brukaren kunne ikkje leggjast til. Prøv igjen.";
            return;
          }
          if (requestedCommand === "create_invitation" && circleInvitationRecipient) {
            circleInvitePersonStatuses.set(
              circleInvitePersonKey(circleInvitationRecipient.circleId, circleInvitationRecipient.userId),
              event.payload.code === "permission_denied" ? "Berre eigarar og moderatorar kan invitere til kretsen." : "Invitasjonen kunne ikkje lagast. Prøv igjen."
            );
            if (circleInviteDialog.open) renderCircleInviteUsers();
            return;
          }
          if (requestedCommand === "create_invitation" && circleShareInvitation) {
            createCircleShareLink.disabled = false;
            circleInviteStatus.textContent = event.payload.code === "permission_denied"
              ? "Berre eigarar og moderatorar kan invitere til kretsen."
              : "Invitasjonslenkja kunne ikkje lagast. Prøv igjen.";
            return;
          }
          if (requestedCommand === "create_invitation" && invitationRecipient) {
            channelMemberStatus.textContent = "Invitasjonen kunne ikkje lagast. Prøv igjen.";
            return;
          }
          if (requestedCommand === "open_direct_channel") {
            if (directCircleInvitation) {
              circleInvitePersonStatuses.set(
                circleInvitePersonKey(directCircleInvitation.circleId, directCircleInvitation.userId),
                event.payload.code === "not_found" ? "Brukaren finst ikkje lenger." : "Direktemeldinga kunne ikkje opnast. Prøv igjen."
              );
              if (circleInviteDialog.open) renderCircleInviteUsers();
            } else if (directInvitationMessage) {
              channelMemberStatus.textContent = "Direktemeldinga kunne ikkje opnast. Prøv igjen.";
            } else if (directPersonUserId) {
              peopleDirectStatuses.set(directPersonUserId, event.payload.code === "not_found"
                ? "Brukaren finst ikkje lenger. Oppdater lista og prøv igjen."
                : event.payload.code === "conflict"
                  ? "Samtalen kunne ikkje opnast. Prøv igjen."
                  : "Kunne ikkje opne samtalen. Prøv igjen.");
              rerenderOpenChannelMembers();
            } else {
              directMessageStatus.textContent = event.payload.code === "not_found"
                ? "Brukaren finst ikkje lenger. Lukk dialogen og prøv på nytt."
                : event.payload.code === "conflict"
                  ? "Du kan ikkje starte ei direktesamtale med deg sjølv."
                  : "Samtalen kunne ikkje opnast. Prøv igjen.";
              openDirect.disabled = !directUser.value;
            }
            return;
          }
          if (requestedCommand === "leave_circle") {
            circleMembershipNotice.textContent = "Vennekretsen kunne ikkje forlatast. Eigaren må slette kretsen i administrasjon.";
            return;
          }
          if (requestedCommand === "leave_channel") {
            onboardingNotice.textContent = event.payload.code === "permission_denied"
              ? "Standardkanalen Prat kan ikkje forlatast."
              : "Kanalen kunne ikkje forlatast. Prøv igjen.";
            return;
          }
          console.error("Sprøyt-kommando feila", {
            requestId: event.request_id,
            command: requestedCommand || "ukjend",
            code: event.payload.code,
            message: serverWording,
            channelId: activeChannelId
          });
          const passiveCommands = new Set([
            "list_channel_reactions", "list_thread_summaries", "mark_read", "mark_thread_read",
            "list_users", "list_my_channels", "list_my_circles", "list_mentions", "list_tasks"
          ]);
          if (passiveCommands.has(requestedCommand ?? "")) {
            setConnectionStatus("Kunne ikkje oppdatere samtalen.");
            return;
          }
          pushSystem(event.payload.message);
        }
      }

      function renderChannels() {
        renderPrimaryNavigation();
        renderBottomNavigation();
        renderConversationDrawer();
      }

      function renderConversationDrawer(): void {
        // A background refresh must not close the menu someone is using.
        const openCircleMenu = conversationList.querySelector<HTMLElement>("[data-circle-menu-id][open]")?.dataset.circleMenuId;
        conversationList.replaceChildren();
        const active = knownChannels.find((channel) => channel.id === activeChannelId);
        mobileActiveConversationLabel.textContent = active
          ? (active.is_direct ? directChannelLabel(active) : `# ${active.name}`)
          : "Prat";
        mobileActiveConversation.setAttribute("aria-current", active ? "page" : "false");
        mobilePeopleShortcut.disabled = channelPeopleButton.disabled;
        const query = conversationQuery.trim().toLocaleLowerCase();
        const matches = (value: string) => !query || value.toLocaleLowerCase().includes(query);
        const appendHeading = (text: string, circle?: Circle) => {
          if (circle) {
            const row = document.createElement("div");
            row.className = "conversation-circle-heading";
            const heading = document.createElement("h3");
            heading.textContent = text;
            row.append(heading);
            const menu = document.createElement("details");
            menu.className = "conversation-circle-menu";
            menu.dataset.circleMenuId = circle.id;
            menu.open = circle.id === openCircleMenu;
            const summary = document.createElement("summary");
            summary.setAttribute("aria-label", `Val for ${circle.name}`);
            summary.title = `Val for ${circle.name}`;
            summary.textContent = "⋯";
            const actions = document.createElement("div");
            actions.className = "conversation-circle-menu-actions";
            const addAction = (label: string, action: () => void): void => {
              const button = document.createElement("button");
              button.type = "button";
              button.textContent = label;
              button.addEventListener("click", () => { menu.open = false; action(); });
              actions.append(button);
            };
            // Membership policy permits every circle member to create a
            // channel. The server remains the authorization boundary.
            addAction("Ny kanal", () => openChannelManagement(circle.id, "create"));
            addAction("Finn opne kanalar", () => openChannelManagement(circle.id, "discover"));
            if (["owner", "moderator"].includes(circle.role)) addAction("Inviter person", () => openCircleInviteDialog(circle.id));
            menu.append(summary, actions);
            row.append(menu);
            conversationList.append(row);
            return;
          }
          const heading = document.createElement("h3");
          heading.textContent = text;
          conversationList.append(heading);
        };
        const appendConversation = (channel: Channel, label: string, context = "") => {
          if (!matches(`${label} ${context}`)) return false;
          const unreadCount = Math.max(0, channel.latest_sequence - channel.last_read_sequence);
          const row = document.createElement("div");
          row.className = "conversation-row";
          const button = document.createElement("button");
          button.type = "button";
          button.className = "conversation-select";
          button.setAttribute("aria-current", channel.id === activeChannelId ? "page" : "false");
          if (unreadCount > 0) button.classList.add("has-unread");
          const name = document.createElement("span");
          name.className = "conversation-label";
          name.textContent = label;
          button.append(name);
          if (unreadCount > 0) {
            const unread = document.createElement("span");
            unread.className = "unread";
            unread.textContent = approximateUnreadCount(unreadCount);
            unread.setAttribute("aria-label", `${unreadCount} uleste meldingar`);
            button.append(unread);
          } else if (context) {
            const meta = document.createElement("span");
            meta.className = "conversation-meta";
            meta.textContent = context;
            button.append(meta);
          }
          button.addEventListener("click", () => {
            selectChannel(channel);
            if (window.matchMedia("(max-width: 640px)").matches) setMobileConversationDrawerOpen(false, true);
          });
          row.append(button);
          if (!channel.is_direct) {
            row.classList.add("has-notification-toggle");
            const subscribed = channelNotificationIds.has(channel.id);
            const notification = document.createElement("button");
            notification.type = "button";
            notification.className = "channel-notification-toggle";
            notification.disabled = pendingChannelNotificationIds.has(channel.id);
            notification.setAttribute("aria-pressed", String(subscribed));
            notification.setAttribute("aria-label", subscribed
              ? `Slå av varsel for ${channel.name}`
              : `Slå på varsel for ${channel.name}`);
            notification.title = subscribed ? "Slå av kanalvarsel" : "Slå på kanalvarsel";
            notification.textContent = subscribed ? "🔔" : "🔕";
            notification.addEventListener("click", async () => {
              const enable = !channelNotificationIds.has(channel.id);
              await setChannelNotifications(channel.id, enable);
            });
            row.append(notification);
          }
          conversationList.append(row);
          return true;
        };
        let rendered = 0;
        const shared = knownChannels.filter((channel) => !channel.circle_id && !channel.is_direct && !channel.is_personal);
        const direct = knownChannels.filter((channel) => channel.is_direct);
        const personal = knownChannels.filter((channel) => !channel.is_direct && channel.circle_id);
        if (shared.some((channel) => matches(channel.name))) {
          appendHeading("Felles");
          shared.forEach((channel) => { if (appendConversation(channel, `# ${channel.name}`, "Felles")) rendered += 1; });
        }
        for (const [circleId, circle] of knownCircles) {
          const channels = personal.filter((channel) => channel.circle_id === circleId);
          if (!matches(circle.name) && !channels.some((channel) => matches(channel.name))) continue;
          appendHeading(circle.name, circle);
          channels.forEach((channel) => { if (appendConversation(channel, `# ${channel.name}`, circle.name)) rendered += 1; });
        }
        if (direct.some((channel) => matches(directChannelLabel(channel)))) {
          appendHeading("Direkte");
          direct.forEach((channel) => { if (appendConversation(channel, directChannelLabel(channel), "Direkte")) rendered += 1; });
        }
        if (!query || matches("ny samtale")) {
          const start = document.createElement("button");
          start.type = "button";
          start.className = "conversation-action";
          start.textContent = "+ Ny samtale …";
          start.addEventListener("click", () => {
            if (window.matchMedia("(max-width: 640px)").matches) setMobileConversationDrawerOpen(false);
            openDirectMessageDialog();
          });
          conversationList.append(start);
        }
        if (rendered === 0) {
          const empty = document.createElement("p");
          empty.className = "conversation-empty";
          empty.textContent = query ? "Ingen samtalar passar søket." : "Ingen samtalar enno.";
          conversationList.prepend(empty);
        }
      }

      function renderBottomNavigation() {
        bottomChannelList.replaceChildren();
        bottomCircleContent.replaceChildren();
        const activeCircle = activeCircleId ? knownCircles.get(activeCircleId) : undefined;
        const activeChannel = knownChannels.find((channel) => channel.id === activeChannelId);
        const sharedChannels = knownChannels.filter((channel) => !channel.circle_id && !channel.is_direct && !channel.is_personal);
        const directChannels = knownChannels.filter((channel) => channel.is_direct);
        const showingShared = !activeCircle && activeRootScope === "shared";
        const showingDirect = !activeCircle && activeRootScope === "direct";
        const activeChannelInScope = activeChannel && (activeCircle
          ? activeChannel.circle_id === activeCircleId
          : (showingDirect ? Boolean(activeChannel.is_direct) : (!activeChannel.circle_id && !activeChannel.is_direct)));
        const channelLabel = activeChannelInScope
          ? (activeChannel.is_direct ? directChannelLabel(activeChannel) : `# ${activeChannel.name}`)
          : (showingDirect ? "Direktesamtalar" : "# Kanal");
        const circleLabel = activeCircle?.name || (showingDirect ? "Direkte" : "Felles");
        const bottomChannelLabel = bottomChannelToggle.querySelector(".bottom-navigation-label");
        if (!(bottomChannelLabel instanceof HTMLElement)) throw new Error("Manglar kanalmerke i botnnavigasjonen");
        bottomChannelLabel.textContent = channelLabel;
        bottomChannelToggle.setAttribute("aria-label", `Vel kanal. Aktiv kanal: ${activeChannelInScope ? (activeChannel.is_direct ? directChannelLabel(activeChannel) : activeChannel.name) : "ingen"}`);
        const bottomCircleLabel = bottomCircleToggle.querySelector(".bottom-navigation-label");
        if (!(bottomCircleLabel instanceof HTMLElement)) throw new Error("Manglar områdemerke i botnnavigasjonen");
        bottomCircleLabel.textContent = `◎ ${circleLabel}`;
        bottomCircleToggle.setAttribute("aria-label", `Vel område. Aktivt område: ${circleLabel}`);

        const sharedUnreadCount = sharedChannels.reduce(
          (total, channel) => total + Math.max(0, channel.latest_sequence - channel.last_read_sequence),
          0
        );
        const directUnreadCount = directChannels.reduce(
          (total, channel) => total + Math.max(0, channel.latest_sequence - channel.last_read_sequence),
          0
        );
        updateCircleToolButtons(sharedUnreadCount, directUnreadCount);
        if (knownCircles.size === 0) {
          const empty = document.createElement("p");
          empty.className = "status";
          empty.textContent = "Ingen vennekretsar enno";
          bottomCircleContent.append(empty);
        } else {
          for (const [circleId, circle] of knownCircles) {
            const channels = knownChannels.filter((channel) => channel.circle_id === circleId);
            const unreadCount = channels.reduce(
              (total, channel) => total + Math.max(0, channel.latest_sequence - channel.last_read_sequence),
              0
            );
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = circle.name;
            button.setAttribute("aria-current", circleId === activeCircleId ? "page" : "false");
            if (unreadCount > 0) {
              button.classList.add("has-unread");
              const unread = document.createElement("span");
              unread.className = "unread";
              unread.textContent = approximateUnreadCount(unreadCount);
              unread.setAttribute("aria-label", `${unreadCount} uleste meldingar i ${circle.name}`);
              button.append(unread);
            }
            button.addEventListener("click", () => {
              setActiveCircle(circleId);
              circleSelect.value = circleId;
              sendCommand("list_joinable_channels", { circle_id: circleId });
              closeBottomNavigation(bottomCirclePanel, bottomCircleToggle);
              const preferredChannel = preferredCircleChannel(circleId, channels);
              if (preferredChannel) selectChannel(preferredChannel);
              else renderChannels();
            });
            bottomCircleContent.append(button);
          }
        }

        const scopedChannels = activeCircleId
          ? knownChannels.filter((channel) => channel.circle_id === activeCircleId)
          : (showingDirect ? directChannels : sharedChannels);
        const emptyText = showingDirect
          ? "Ingen direktesamtalar enno."
          : (activeCircleId ? "Ingen kanalar i den valde kretsen." : "Ingen felleskanalar enno.");
        appendBottomChannelButtons(scopedChannels, bottomChannelList, emptyText);
        const selectedCircleId = activeCircleId;
        if (selectedCircleId) {
          const discover = document.createElement("button");
          discover.type = "button";
          discover.className = "channel-group-action";
          discover.textContent = "+ Finn fleire kanalar";
          discover.addEventListener("click", () => {
            closeBottomNavigation(bottomChannelPanel, bottomChannelToggle);
            openChannelManagement(selectedCircleId);
          });
          bottomChannelList.append(discover);
          if (activeChannel?.circle_id === activeCircleId && activeChannel.name.trim().toLocaleLowerCase() !== "prat") {
            const leave = document.createElement("button");
            leave.type = "button";
            leave.className = "channel-group-action danger-button";
            leave.textContent = `Forlat # ${activeChannel.name}`;
            leave.addEventListener("click", () => {
              closeBottomNavigation(bottomChannelPanel, bottomChannelToggle);
              if (!window.confirm(`Vil du forlate kanalen ${activeChannel.name}? Du kan bli med igjen seinare dersom kanalen er open.`)) return;
              sendCommand("leave_channel", { channel_id: activeChannel.id });
            });
            bottomChannelList.append(leave);
          }
        } else if (showingDirect) {
          const startDirect = document.createElement("button");
          startDirect.type = "button";
          startDirect.className = "channel-group-action";
          startDirect.textContent = "+ Ny samtale …";
          startDirect.addEventListener("click", () => {
            closeBottomNavigation(bottomChannelPanel, bottomChannelToggle);
            openDirectMessageDialog();
          });
          bottomChannelList.append(startDirect);
        }
      }

      function activateRootScope(scope: "shared" | "direct"): void {
        const channels = knownChannels.filter((channel) => scope === "direct"
          ? Boolean(channel.is_direct)
          : (!channel.circle_id && !channel.is_direct));
        navigation.activateRootScope(scope);
        syncRenderedNavigation();
        circleSelect.value = "";
        closeBottomNavigation(bottomCirclePanel, bottomCircleToggle);
        const current = channels.find((channel) => channel.id === activeChannelId);
        if (current) renderChannels();
        else if (channels[0]) selectChannel(channels[0]);
        else renderChannels();
      }

      function updateCircleToolButtons(sharedUnreadCount: number, directUnreadCount: number): void {
        circleToolDirect.setAttribute("aria-pressed", String(!activeCircleId && activeRootScope === "direct"));
        circleToolShared.setAttribute("aria-pressed", String(!activeCircleId && activeRootScope === "shared"));
        circleToolDirect.classList.toggle("has-unread", directUnreadCount > 0);
        circleToolDirect.setAttribute("aria-label", directUnreadCount > 0
          ? `Direkte samtalar, ${directUnreadCount} uleste meldingar`
          : "Direkte samtalar");
        circleToolShared.classList.toggle("has-unread", sharedUnreadCount > 0);
        circleToolShared.setAttribute("aria-label", sharedUnreadCount > 0
          ? `Felles, ${sharedUnreadCount} uleste meldingar`
          : "Felles");
      }

      function appendBottomChannelButtons(channels: Channel[], target: HTMLElement, emptyText = "", panel: HTMLDetailsElement = bottomChannelPanel, toggle: HTMLElement = bottomChannelToggle): void {
        if (channels.length === 0 && emptyText) {
          const empty = document.createElement("p");
          empty.className = "status";
          empty.textContent = emptyText;
          target.append(empty);
          return;
        }
        for (const channel of channels) {
          const unreadCount = Math.max(0, channel.latest_sequence - channel.last_read_sequence);
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = channel.is_direct ? directChannelLabel(channel) : `# ${channel.name}`;
          button.setAttribute("aria-current", channel.id === activeChannelId ? "page" : "false");
          if (unreadCount > 0) {
            button.classList.add("has-unread");
            const unread = document.createElement("span");
            unread.className = "unread";
            unread.textContent = approximateUnreadCount(unreadCount);
            unread.setAttribute("aria-label", `${unreadCount} uleste meldingar`);
            button.append(unread);
          }
          button.addEventListener("click", () => {
            closeBottomNavigation(panel, toggle);
            selectChannel(channel);
          });
          target.append(button);
        }
      }

      function closeBottomNavigation(panel: HTMLDetailsElement, toggle: HTMLElement): void {
        panel.open = false;
        toggle.focus();
      }

      function openChannelManagement(circleId: string, focus: "create" | "discover" = "discover"): void {
        const circle = knownCircles.get(circleId);
        if (!circle) return;
        managedCircleId = circleId;
        circleChannelDialog.dataset.returnCircleId = circleId;
        pendingManagedChannelRequestId = null;
        createManagedChannel.disabled = false;
        circleChannelCreateStatus.textContent = "";
        circleSelect.value = circleId;
        setActiveCircle(circleId);
        updateOnboardingButtons();
        circleChannelTitle.textContent = `Kanalar i ${circle.name}`;
        circleJoinableList.innerHTML = '<p class="status">Lastar tilgjengelege kanalar …</p>';
        const owner = circle.role === "owner";
        leaveCircleButton.hidden = owner;
        circleMembershipNotice.textContent = owner
          ? "Eigaren kan ikkje forlate kretsen. Kretsen kan slettast frå administrasjon."
          : "Du mistar tilgang til kanalane i kretsen, men meldingane dine blir ståande.";
        if (window.matchMedia("(max-width: 640px)").matches) setMobileConversationDrawerOpen(false);
        if (!circleChannelDialog.open) circleChannelDialog.showModal();
        sendCommand("list_joinable_channels", { circle_id: circleId });
        window.setTimeout(() => (focus === "create" ? managedChannelName : circleChannelClose).focus(), 0);
      }

      function renderManagedJoinableChannels(channels: Channel[]): void {
        circleJoinableList.replaceChildren();
        if (channels.length === 0) {
          const empty = document.createElement("p");
          empty.className = "status";
          empty.textContent = "Ingen fleire opne kanalar akkurat no.";
          circleJoinableList.append(empty);
          return;
        }
        for (const channel of channels) {
          const card = document.createElement("article");
          card.className = "joinable-channel-card";
          const join = document.createElement("button");
          join.type = "button";
          join.textContent = "Bli med";
          join.setAttribute("aria-label", `Bli med i ${channel.name}`);
          const name = document.createElement("strong");
          name.textContent = `# ${channel.name}`;
          const description = document.createElement("div");
          description.className = "joinable-channel-description";
          if (channel.description) renderMarkdown(channel.description, description);
          else description.textContent = "Ingen kanalomtale enno.";
          join.addEventListener("click", () => sendCommand("join_channel", {
            channel: { type: "id", value: channel.id }
          }));
          card.append(name, description, join);
          circleJoinableList.append(card);
        }
      }

      function updateNavigationCount(id: string, count: number, label: string): void {
        const badge = requireElement(`#${id}`, HTMLElement);
        const button = badge.closest("button");
        if (!(button instanceof HTMLButtonElement)) return;
        badge.hidden = count === 0;
        badge.textContent = count === 0 ? "" : approximateUnreadCount(count);
        badge.setAttribute("aria-label", `${count} ${label}`);
        const navigationLabel = button.dataset.navigationLabel || button.textContent || "Navigasjon";
        const buttonLabel = count === 0 ? navigationLabel : `${navigationLabel}: ${count} ${label}`;
        button.setAttribute("aria-label", buttonLabel);
        button.title = buttonLabel;
        button.dataset.tooltip = buttonLabel;
        button.classList.toggle("has-unread", count > 0);
      }

      function renderPrimaryNavigation() {
        const unreadCount = knownChannels.reduce(
          (total, channel) => total + Math.max(0, channel.latest_sequence - channel.last_read_sequence),
          0
        );
        updateNavigationCount("unread-count", unreadCount, "uleste meldingar");
        updateNavigationCount("mention-count", knownMentions.filter((mention) => !mention.read).length, "uleste omtalar");
        updateNavigationCount("task-count", knownTasks.filter((task) => task.status !== "done").length, "opne oppgåver");
        const inboxKinds: Array<"unread" | "mentions" | "tasks"> = ["unread", "mentions", "tasks"];
        for (const kind of inboxKinds) {
          const navigationButton = document.querySelector(`#show-${kind}`);
          if (navigationButton instanceof HTMLButtonElement) navigationButton.setAttribute("aria-current", activeInboxKind === kind ? "page" : "false");
        }
      }

      function approximateUnreadCount(count: number): string {
        if (count < 25) return String(count);
        if (count < 50) return "25+";
        if (count < 100) return "50+";
        return "100+";
      }

      function showInbox(kind: "unread" | "mentions" | "tasks"): void {
        if (activeInboxKind !== kind) rememberView({ kind: "inbox", inbox: kind });
        persistActiveDraft(); persistThreadDraft();
        const subscribedChannelId = connectionSupervisor.takeSubscribedChannel();
        if (subscribedChannelId) {
          sendCommand("unsubscribe_channel", {
            channel_id: subscribedChannelId
          });
        }
        navigation.deactivateChannel();
        syncRenderedNavigation();
        activeInboxKind = kind;
        setMobileNavigationOpen(false);
        reconnectScrollOffset = null;
        timeline.length = 0;
        threadReplies.clear();
        threadRoots.clear();
        resetThreadSummaries();
        if (threadPanel.open) threadPanel.close();
        messageReactions.clear();
        seenMessageIds.clear();
        resetHistory();
        historyHasMore = false;
        historyLoading = false;
        bodyInput.disabled = true;
        sendButton.disabled = true;
        attachMediaButton.disabled = true;
        messageEmojiPicker.setAttribute("aria-disabled", "true");
        syncComposerState();
        messagesEl.replaceChildren();
        renderConversationIdentity();
        conversationCircle.textContent = "For deg";
        conversationCircle.hidden = false;
        if (kind === "unread") {
          conversationTitle.textContent = "Uleste meldingar";
          const unread = knownChannels
            .filter((channel) => channel.latest_sequence > channel.last_read_sequence)
            .sort((left, right) => (right.latest_sequence - right.last_read_sequence) - (left.latest_sequence - left.last_read_sequence));
          if (unread.length === 0) {
            messagesEl.innerHTML = '<div class="empty-state"><h2>Alt er lese</h2><p>Du har ingen uleste meldingar akkurat no.</p></div>';
          } else {
            const inbox = document.createElement("section");
            inbox.className = "unread-inbox";
            const summary = document.createElement("p");
            summary.className = "unread-inbox-summary";
            const total = unread.reduce((count, channel) => count + channel.latest_sequence - channel.last_read_sequence, 0);
            summary.textContent = `${total} uleste meldingar i ${unread.length} ${unread.length === 1 ? "samtale" : "samtalar"}`;
            inbox.append(summary);
            for (const channel of unread) {
              const button = document.createElement("button");
              button.type = "button";
              button.className = "unread-card";
              const identity = document.createElement("span");
              const name = document.createElement("strong");
              name.textContent = channel.is_direct ? directChannelLabel(channel) : `# ${channel.name}`;
              const context = document.createElement("small");
              context.textContent = channel.circle_id
                ? (knownCircles.get(channel.circle_id)?.name || "Vennekrets")
                : (channel.is_direct ? "Direktemelding" : "Felles");
              const count = document.createElement("span");
              count.className = "unread";
              const unreadCount = channel.latest_sequence - channel.last_read_sequence;
              count.textContent = approximateUnreadCount(unreadCount);
              count.setAttribute("aria-label", `${unreadCount} uleste meldingar`);
              identity.append(name, context);
              button.append(identity, count);
              button.addEventListener("click", () => selectChannel(channel));
              inbox.append(button);
            }
            messagesEl.append(inbox);
          }
        } else if (kind === "mentions") {
          conversationTitle.textContent = "Omtalar";
          messagesEl.innerHTML = '<div class="empty-state"><h2>Lastar omtalar …</h2></div>';
          sendCommand("list_mentions");
        } else {
          conversationTitle.textContent = "Oppgåver";
          messagesEl.innerHTML = '<div class="empty-state"><h2>Lastar oppgåver …</h2></div>';
          sendCommand("list_tasks");
        }
        renderChannels();
      }

      function renderMentionInbox() {
        if (conversationTitle.textContent !== "Omtalar") return;
        messagesEl.replaceChildren();
        if (knownMentions.length === 0) {
          messagesEl.innerHTML = '<div class="empty-state"><h2>Ingen omtalar</h2><p>Når nokon skriv @namnet-ditt, kjem meldinga hit.</p></div>';
          return;
        }
        for (const mention of knownMentions) {
          const card = document.createElement("article");
          card.className = "message";
          const heading = document.createElement("strong");
          heading.textContent = `${mention.message.sender_display_name} i ${mention.channel_name}`;
          const body = document.createElement("p");
          body.textContent = mention.message.body;
          const actions = document.createElement("div");
          actions.className = "onboarding-actions";
          const open = document.createElement("button");
          open.type = "button";
          open.textContent = "Opne samtalen";
          open.addEventListener("click", () => {
            navigateToMessage({ channelId: mention.message.channel_id, messageId: mention.message.id,
              sequence: mention.message.sequence, threadId: mention.message.parent_message_id });
          });
          actions.append(open);
          if (!mention.read) {
            const read = document.createElement("button");
            read.type = "button";
            read.textContent = "Marker lesen";
            read.addEventListener("click", () => sendCommand("mark_mention_read", { message_id: mention.message.id }));
            actions.append(read);
          }
          const task = document.createElement("button");
          task.type = "button";
          task.textContent = "Lag oppgåve";
          task.addEventListener("click", () => createTaskFromMention(mention, card));
          actions.append(task);
          card.append(heading, body, actions);
          if (!mention.read) card.dataset.unread = "true";
          messagesEl.append(card);
        }
      }

      function createTaskFromMention(mention: Mention, card: HTMLElement): void {
        if (card.querySelector(".task-editor")) return;
        const editor = document.createElement("form");
        editor.className = "task-editor";
        const title = document.createElement("input");
        title.required = true;
        title.maxLength = 240;
        title.setAttribute("aria-label", "Oppgåvetittel");
        title.value = mention.message.body.replace(/@\S+/g, "").trim();
        const process = document.createElement("input");
        process.setAttribute("aria-label", "Heart-prosess-ID");
        process.placeholder = "Heart-prosess-ID (valfritt)";
        const save = document.createElement("button");
        save.type = "submit";
        save.textContent = "Lagre oppgåve";
        editor.append(title, process, save);
        editor.addEventListener("submit", (event) => {
          event.preventDefault();
          if (!title.value.trim()) return;
          if (!currentParticipantId) return;
          sendCommand("create_task", {
            source_message_id: mention.message.id,
            assignee_id: currentParticipantId,
            title: title.value.trim(),
            process_link_id: process.value.trim() || null
          });
        });
        card.append(editor);
        title.focus();
      }

      function renderTaskInbox() {
        if (conversationTitle.textContent !== "Oppgåver") return;
        messagesEl.replaceChildren();
        if (knownTasks.length === 0) {
          messagesEl.innerHTML = '<div class="empty-state"><h2>Ingen oppgåver</h2><p>Du kan gjere ei @omtale om til ei oppgåve.</p></div>';
          return;
        }
        for (const task of knownTasks) {
          const card = document.createElement("article");
          card.className = "message";
          const heading = document.createElement("strong");
          heading.textContent = task.title;
          const details = document.createElement("p");
          details.textContent = `${task.channel_name}${task.process_link_id ? ` · Heart ${task.process_link_id}` : ""}`;
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.textContent = task.status === "done" ? "Opne igjen" : "Ferdig";
          toggle.addEventListener("click", () => sendCommand("set_task_done", {
            task_id: task.id, done: task.status !== "done"
          }));
          card.append(heading, details, toggle);
          if (task.status === "done") card.dataset.done = "true";
          messagesEl.append(card);
        }
      }

      function selectChannel(channel: Channel): void {
        directNavigationEpoch++;
        if (!channel) return;
        if (channel.id === activeChannelId && channel.id === connectionSupervisor.snapshot().subscribedChannelId) return;
        if (!pendingViewTarget) rememberView({ kind: "conversation", channelId: channel.id,
          ...(pendingMessageLink?.channelId === channel.id ? { messageId: pendingMessageLink.messageId,
            ...(pendingMessageLink.sequence ? { sequence: pendingMessageLink.sequence } : {}),
            ...(pendingMessageLink.threadId ? { threadId: pendingMessageLink.threadId } : {}) } : {}) },
          managementTarget?.kind === "community" && ["people", "create-channel"].includes(managementTarget.destination.kind) ? "replace" : "push");
        if (channel.id !== activeChannelId && activeThreadRootId) quietlyNavigate(closeThreadState);
        if (pendingMessageLink && pendingMessageLink.channelId !== channel.id) pendingMessageLink = null;
        messageLinkHistoryRequestId = null;
        composerScopeGeneration += 1;
        persistActiveDraft();
        setMobileNavigationOpen(false);
        activeInboxKind = null;
        const previousChannelId = connectionSupervisor.takeSubscribedChannel();
        if (previousChannelId) sendCommand("unsubscribe_channel", { channel_id: previousChannelId });
        if (!developmentPreviewActive) legacyChannelScroll.prepare({ key: `channel:${channel.id}`, messageIds: [],
          initialReadSequence: channel.last_read_sequence, initialUnreadLimit: 20, loading: true });
        timeline.length = 0;
        threadReplies.clear();
        threadRoots.clear();
        resetThreadSummaries();
        if (threadPanel.open) threadPanel.close();
        seenMessageIds.clear();
        resetHistory();
        historyHasMore = false;
        historyLoading = true;
        messagesEl.replaceChildren();
        navigation.setActiveChannel(channel);
        syncRenderedNavigation();
        restoreActiveDraft();
        const upload = channelUploads.get(channel.id);
        setUploadStatus(upload?.status ?? "", upload?.kind ?? "progress");
        if (channel.circle_id) {
          circleSelect.value = channel.circle_id;
        } else {
          circleSelect.value = "";
        }
        reconnectScrollOffset = null;
        closeMentionSuggestions();
        if (channel.circle_id) sendCommand("list_circle_users", { circle_id: channel.circle_id });
        requestReactionSnapshot(channel.id);
        renderMediaPreviews();
        requestedChannelSlug = channel.slug;
        renderConversationIdentity();
        renderChannels();
        updateAgentAccessControls();
        bodyInput.disabled = true;
        sendButton.disabled = true;
        attachMediaButton.disabled = true;
        messageEmojiPicker.setAttribute("aria-disabled", "true");
        setConnectionStatus("Koplar til samtalen …");
        historySubscriptionRequestId = sendCommand("subscribe_channel", { channel_id: channel.id });
        if (historySubscriptionRequestId) startHistoryTimeout(historySubscriptionRequestId);
        else {
          failHistoryLoad("Vent på samband og prøv å laste meldingane igjen.");
          setConnectionStatus("Vent på samband - trykk på samtalen for å prøve igjen");
        }
      }

      function updateAgentAccessControls() {
        const channel = knownChannels.find((item) => item.id === activeChannelId);
        const canDelegate = channel?.role === "owner" || channel?.role === "moderator";
        createAgentAccessButton.disabled = !canDelegate || temporaryAgentId !== null;
        if (!activeChannelId && temporaryAgentId === null) {
          agentAccessNotice.textContent = "Vel ei samtale for å lage tilgang.";
        } else if (!canDelegate && temporaryAgentId === null) {
          agentAccessNotice.textContent = "Berre eigarar og moderatorar kan gi agenttilgang til denne samtalen.";
        } else if (temporaryAgentId === null) {
          agentAccessNotice.textContent = "Klar til å lage kortliva agenttilgang for denne samtalen.";
        }
      }

      async function createTemporaryAgentAccess() {
        if (!activeChannelId || temporaryAgentId !== null) return;
        createAgentAccessButton.disabled = true;
        agentAccessNotice.textContent = "Lagar kortliva agenttilgang …";
        const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
        let created: CreatedAgent | null = null;
        try {
          created = await agentsApi.create({ displayName: "Kortliva MCP-agent", provider: "sproyt-owner-ui", serviceIdentity: crypto.randomUUID(), purpose: `Kortliva MCP-tilgang til kanal ${activeChannelId}`, rateLimitPerMinute: 30, expiresAt });
          for (const scope of ["read_history", "send_messages"] as const) {
            await agentsApi.grant(created.agentId, activeChannelId, scope, expiresAt);
          }
          temporaryAgentId = created.agentId;
          agentCredential.value = created.credential;
          agentCredential.hidden = false;
          copyAgentCredentialButton.hidden = false;
          revokeAgentAccessButton.hidden = false;
          agentAccessNotice.textContent = `Tilgangen ${created.agentId} er klar i 30 minutt. Kopier credentialen no, og trekk han tilbake når testen er ferdig.`;
        } catch (error) {
          if (created) {
            await agentsApi.revoke(created.agentId).catch(() => {});
          }
          agentAccessNotice.textContent = `Kunne ikkje lage agenttilgang: ${error instanceof Error ? error.message : "ukjend feil"}`;
          updateAgentAccessControls();
        }
      }

      async function revokeTemporaryAgentAccess() {
        if (!temporaryAgentId) return;
        revokeAgentAccessButton.disabled = true;
        try {
          await agentsApi.revoke(temporaryAgentId);
          temporaryAgentId = null;
          agentCredential.value = "";
          agentCredential.hidden = true;
          copyAgentCredentialButton.hidden = true;
          revokeAgentAccessButton.hidden = true;
          revokeAgentAccessButton.disabled = false;
          updateAgentAccessControls();
          agentAccessNotice.textContent = "Agenttilgangen er trekt tilbake.";
        } catch (error) {
          revokeAgentAccessButton.disabled = false;
          agentAccessNotice.textContent = `Kunne ikkje trekkje tilbake agenttilgangen: ${error instanceof Error ? error.message : "ukjend feil"}`;
        }
      }

      function updateDirectActivity(message: ChatMessage): void {
        const channel = knownChannels.find(item => item.id === message.channel_id);
        if (!channel?.is_direct) return;
        const previous = channel.direct_activity;
        if (!message.deleted_at && (!previous?.last_message_at || Date.parse(message.sent_at) > Date.parse(previous.last_message_at))) {
          channel.direct_activity = { score: previous?.score ?? 0,
            calculated_at: previous?.calculated_at ?? new Date().toISOString(), last_message_at: message.sent_at };
        }
        // Coalesce acknowledgements + broadcasts. Historical scoring stays on
        // the server; no per-message history download or local usage counters.
        if (directActivityRefreshTimer !== null) return;
        const owner = currentParticipantId;
        directActivityRefreshTimer = setTimeout(() => {
          directActivityRefreshTimer = null;
          if (currentParticipantId === owner) sendCommand("list_my_channels");
        }, 15_000);
      }

      function refreshEditedExcerpt(message: ChatMessage): void {
        if (message.parent_message_id) return;
        const channel = knownChannels.find(item => item.id === message.channel_id);
        if (!channel) return;
        channel.latest_excerpt = null;
        renderChannels();
        sendCommand("list_my_channels");
      }

      function updateDirectoryThreadUnread(): void {
        const channel = knownChannels.find(item => item.id === activeChannelId);
        if (channel && threadSummaryReady) channel.has_unread_thread_replies = [...threadSummaries.values()].some(item => item.unread_count > 0);
      }

      function updateLatestSequence(message: ChatMessage): void {
        const { channel_id: channelId, sequence } = message;
        const channel = knownChannels.find((item) => item.id === channelId);
        if (!channel) return;
        if (!message.parent_message_id && !message.deleted_at && message.sender_id !== currentParticipantId && channel.latest_incoming_root_sequence !== undefined) {
          channel.latest_incoming_root_sequence = Math.max(channel.latest_incoming_root_sequence, sequence);
        }
        if (message.parent_message_id && !message.deleted_at && message.sender_id !== currentParticipantId && sequence > channel.latest_sequence) channel.has_unread_thread_replies = true;
        if (!message.parent_message_id && !message.deleted_at && sequence >= channel.latest_sequence) {
          channel.latest_excerpt = message.sender_display_name + " · " + Array.from(message.body).slice(0, 96).join("");
        }
        channel.latest_sequence = Math.max(channel.latest_sequence || 0, sequence);
      }

      function acknowledgeVisible(key: string, messageIds: readonly string[]): void {
        if (!activeChannelId || document.visibilityState === "hidden" || !document.hasFocus()) return;
        const thread = key === `thread:${activeThreadRootId}` && activeThreadRootId !== null;
        if (key !== `channel:${activeChannelId}` && !thread) return;
        const roots = timeline.flatMap(item => item.type === "message" ? [item.message] : []);
        const candidates = thread ? [...roots, ...(threadReplies.get(activeThreadRootId!) ?? []),
          ...(threadRoots.has(activeThreadRootId!) ? [threadRoots.get(activeThreadRootId!)!] : [])] : roots;
        const visible = candidates.filter(message => message.channel_id === activeChannelId && messageIds.includes(message.id));
        const channel = knownChannels.find(item => item.id === activeChannelId);
        const sequence = readSequencePastDeleted(Math.max(channel?.last_read_sequence ?? 0, ...visible.map(message => message.sequence)), activeChannelId,
          [...roots, ...threadReplies.values()].flat());
        visibleRead.confirm(`channel:${activeChannelId}`, channel?.last_read_sequence ?? 0);
        visibleRead.acknowledge(`channel:${activeChannelId}`, sequence,
          () => sendCommand("mark_read", { channel_id: activeChannelId!, sequence }));
        if (thread) {
          const replySequence = Math.max(0, ...visible.filter(message => message.parent_message_id === activeThreadRootId).map(message => message.sequence));
          visibleRead.acknowledge(key, replySequence, () => {
            const rootId = activeThreadRootId!;
            const requestId = sendCommand("mark_thread_read", { root_message_id: rootId, sequence: replySequence });
            threadSummaryState.trackRead(requestId, rootId, replySequence);
            return requestId;
          });
        }
      }

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") { hiddenSince = Date.now(); return; }
        resumeAfterBackground(false);
        hiddenSince = null;
        sendCommand("list_my_channels");
        void favoriteCircles.refresh(false);
      });

      function pushSystem(text: string): void {
        timeline.push({ type: "system", text });
        renderTimeline();
      }

      function loadOlderHistory() {
        if (!activeChannelId || !historyHasMore || historyLoading || connectionSupervisor.snapshot().subscribedChannelId !== activeChannelId) return;
        if (historyBefore === null) return;
        historyLoading = true;
        historyError = undefined;
        refreshDevelopmentPreview();
        const requestId = sendCommand("load_recent_messages", {
          channel_id: activeChannelId,
          before: historyBefore,
          limit: historyPageSize
        });
        if (requestId) {
          historyRequestIds.add(requestId);
          activeHistoryRequestId = requestId;
          startHistoryTimeout(requestId);
        } else failHistoryLoad("Vent på samband og prøv å laste eldre meldingar igjen.");
      }

      function finishHistoryLoad() {
        if (historyTimer !== null) clearTimeout(historyTimer);
        historyTimer = null;
        activeHistoryRequestId = null;
        historySubscriptionRequestId = null;
        historyLoading = false;
        historyError = undefined;
      }

      function resetHistory() {
        finishHistoryLoad();
        historyBefore = null;
        historyHasMore = false;
        // Retain outstanding ids until their responses arrive. A late page from
        // a previous selection must not fall through as a live catch-up response.
      }

      function failHistoryLoad(message: string) {
        const wasLoading = historyLoading;
        const previousError = historyError;
        finishHistoryLoad();
        messageLinkHistoryRequestId = null;
        historyError = wasLoading ? message : previousError;
        refreshDevelopmentPreview();
      }

      function startHistoryTimeout(requestId: string) {
        if (historyTimer !== null) clearTimeout(historyTimer);
        historyTimer = setTimeout(() => {
          if (requestId === activeHistoryRequestId || requestId === historySubscriptionRequestId || requestId === messageLinkHistoryRequestId) {
            failHistoryLoad("Lastinga tok for lang tid. Prøv igjen.");
          }
        }, 20_000);
      }

      function updateHistoryPage(messages: ChatMessage[], limit: number) {
        const page = historyPage(messages, limit);
        if (page.before !== null && historyBefore !== null && page.before >= historyBefore) {
          historyError = "Historikken kunne ikkje lastast vidare. Prøv igjen.";
          return { ...page, hasRoots: true };
        }
        if (page.before !== null) historyBefore = page.before;
        historyHasMore = page.hasMore;
        return page;
      }

      function retryHistory() {
        if (connectionSupervisor.snapshot().subscribedChannelId === activeChannelId && historyBefore !== null) {
          if (pendingMessageLink) {
            historyError = undefined;
            const revealed = seekPendingMessageLink();
            renderTimeline({ preserveScroll: !revealed,
              revealMessageId: revealed ? developmentChannelRevealMessageId : null });
          } else loadOlderHistory();
        }
        else {
          const channel = knownChannels.find(item => item.id === activeChannelId);
          if (channel) selectChannel(channel);
        }
      }

      function renderTimeline({ preserveScroll = false, forceBottom = false, revealMessageId = null }: Readonly<{ preserveScroll?: boolean; forceBottom?: boolean; revealMessageId?: string | null }> = {}): void {
        if (revealMessageId) developmentChannelRevealMessageId = revealMessageId;
        if (developmentPreviewActive) refreshDevelopmentPreview();
        else {
          const messages = timeline.flatMap(item => item.type === "message" && visibleTimelineMessage(item.message) ? [item.message] : []).sort((a, b) => a.sequence - b.sequence);
          legacyChannelScroll.prepare({ key: activeChannelId ? `channel:${activeChannelId}` : null,
            messageIds: messages.map(message => message.id), messageSequences: messages.map(message => message.sequence),
            initialReadSequence: knownChannels.find(channel => channel.id === activeChannelId)?.last_read_sequence,
            initialUnreadLimit: 20,
            loading: historyLoading, hasOlder: historyHasMore, error: historyError,
            waitingForLink: pendingMessageLink !== null, revealMessageId });
        }
        const previousHeight = messagesEl.scrollHeight;
        const previousTop = messagesEl.scrollTop;
        const wasNearBottom = previousHeight - previousTop - messagesEl.clientHeight < 80;
        const interaction = captureMessageInteraction(messagesEl);
        messagesEl.replaceChildren();
        for (const item of timeline) {
          if (item.type === "message" && visibleTimelineMessage(item.message)) {
            appendMessage(item.message);
          } else if (item.type === "system") {
            appendSystem(item.text);
          }
        }
        renderMermaidDiagrams();
        restoreMessageInteraction(messagesEl, interaction);
        if (!developmentPreviewActive) return; // The shared controller restores the visible legacy viewport.
        if (preserveScroll) {
          messagesEl.scrollTop = messagesEl.scrollHeight - previousHeight + previousTop;
        } else if (revealMessageId) {
          revealTimelineMessage(revealMessageId);
        } else if (forceBottom) {
          settleConversationAtBottom();
        } else if (wasNearBottom) {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
      }

      function revealTimelineMessage(messageId: string): void {
        const reveal = () => {
          const card = [...messagesEl.querySelectorAll("[data-message-id]")]
            .find((candidate): candidate is HTMLElement => candidate instanceof HTMLElement && candidate.dataset.messageId === messageId);
          if (!card) return;
          const cardRect = card.getBoundingClientRect();
          const viewportRect = messagesEl.getBoundingClientRect();
          const delta = cardRect.bottom - viewportRect.bottom + 12;
          if (delta > 0) messagesEl.scrollTop += delta;
        };
        reveal();
        requestAnimationFrame(() => {
          reveal();
          requestAnimationFrame(reveal);
        });
        window.setTimeout(reveal, 150);
        messagesEl.querySelectorAll("img").forEach((image) => {
          if (!image.complete) image.addEventListener("load", reveal, { once: true });
        });
        messagesEl.querySelectorAll("video").forEach((video) => {
          if (video.readyState < 1) video.addEventListener("loadedmetadata", reveal, { once: true });
        });
      }

      function captureMessageInteraction(container: HTMLElement): MessageInteraction | null {
        const picker = container.querySelector(".reaction-picker[open]");
        if (!(picker instanceof HTMLDetailsElement)) return null;
        const card = picker.closest("[data-message-id]");
        const messageId = card instanceof HTMLElement ? card.dataset.messageId : undefined;
        if (!messageId) return null;
        const input = picker.querySelector("input");
        return {
          messageId,
          customReaction: input?.value || "",
          focusCustomReaction: document.activeElement === input,
          focusReactionSummary: document.activeElement === picker.querySelector("summary")
        };
      }

      function restoreMessageInteraction(container: HTMLElement, interaction: MessageInteraction | null): void {
        if (!interaction) return;
        const card = [...container.querySelectorAll("[data-message-id]")]
          .find((candidate): candidate is HTMLElement => candidate instanceof HTMLElement && candidate.dataset.messageId === interaction.messageId);
        const picker = card?.querySelector(".reaction-picker");
        if (!card || !(picker instanceof HTMLDetailsElement)) return;
        card.classList.add("reaction-picker-requested");
        picker.open = true;
        const input = picker.querySelector("input");
        if (input) input.value = interaction.customReaction;
        if (input && interaction.focusCustomReaction) input.focus({ preventScroll: true });
        else if (interaction.focusReactionSummary) picker.querySelector("summary")?.focus({ preventScroll: true });
      }

      function settleConversationAtBottom() {
        const scroll = () => { messagesEl.scrollTop = messagesEl.scrollHeight; };
        scroll();
        requestAnimationFrame(() => {
          scroll();
          requestAnimationFrame(scroll);
        });
        window.setTimeout(scroll, 150);
        messagesEl.querySelectorAll("img").forEach((image) => {
          if (!image.complete) image.addEventListener("load", scroll, { once: true });
        });
        messagesEl.querySelectorAll("video").forEach((video) => {
          if (video.readyState < 1) video.addEventListener("loadedmetadata", scroll, { once: true });
        });
      }

      function restoreConversationScrollOffset(offset: number): void {
        const restore = () => {
          messagesEl.scrollTop = Math.max(0, messagesEl.scrollHeight - messagesEl.clientHeight - offset);
        };
        restore();
        requestAnimationFrame(restore);
        messagesEl.querySelectorAll("img").forEach((image) => {
          if (!image.complete) image.addEventListener("load", restore, { once: true });
        });
        messagesEl.querySelectorAll("video").forEach((video) => {
          if (video.readyState < 1) video.addEventListener("loadedmetadata", restore, { once: true });
        });
      }

      function renderMessage(message: ChatMessage): void {
        appendTimelineMessage(message);
        renderTimeline();
      }

      function appendTimelineMessage(message: ChatMessage, live = false): void {
        if (seenMessageIds.has(message.id)) return;
        seenMessageIds.add(message.id);
        if (message.parent_message_id) {
          const replies = threadReplies.get(message.parent_message_id) || [];
          replies.push(message);
          replies.sort((left, right) => left.sequence - right.sequence);
          threadReplies.set(message.parent_message_id, replies);
          if (live) threadSummaryState.addReply(message, currentParticipantId);
          if (activeThreadRootId === message.parent_message_id) {
            const localReply = message.sender_id === currentParticipantId && [...pendingThreadReplies.values()]
              .some(pending => pending.rootId === message.parent_message_id && pending.body === message.body);
            renderThread({ revealOwn: localReply });
          }
          return;
        }
        timeline.push({ type: "message", message });
      }

      function replaceTimelineMessage(message: ChatMessage): void {
        if (message.parent_message_id) {
          const replies = threadReplies.get(message.parent_message_id) || [];
          const index = replies.findIndex((candidate) => candidate.id === message.id);
          if (index >= 0) replies[index] = message;
          else replies.push(message);
          replies.sort((left, right) => left.sequence - right.sequence);
          threadReplies.set(message.parent_message_id, replies);
          if (activeThreadRootId === message.parent_message_id) renderThread();
          return;
        }
        if (threadRoots.has(message.id)) {
          threadRoots.set(message.id, message);
          if (activeThreadRootId === message.id) renderThread();
        }
        const item = timeline.find((candidate): candidate is Readonly<{ type: "message"; message: ChatMessage }> => candidate.type === "message" && candidate.message.id === message.id);
        if (item) {
          const index = timeline.indexOf(item);
          if (index >= 0) timeline[index] = { type: "message", message };
        }
        else if (!threadRoots.has(message.id)) appendTimelineMessage(message);
      }

      function prependTimelineMessages(messages: ChatMessage[]): void {
        const older: TimelineItem[] = [];
        for (const message of messages) {
          if (seenMessageIds.has(message.id)) continue;
          seenMessageIds.add(message.id);
          if (message.parent_message_id) {
            const replies = threadReplies.get(message.parent_message_id) || [];
            replies.push(message);
            replies.sort((left, right) => left.sequence - right.sequence);
            threadReplies.set(message.parent_message_id, replies);
            continue;
          }
          older.push({ type: "message", message });
        }
        timeline.unshift(...older);
      }

      function navigateToMessage(link: MessageLink): void {
        const channel = knownChannels.find(item => item.id === link.channelId);
        if (!channel) return;
        rememberView({ kind: "conversation", channelId: link.channelId, messageId: link.messageId,
          ...(link.sequence ? { sequence: link.sequence } : {}), ...(link.threadId ? { threadId: link.threadId } : {}) });
        pendingMessageLink = link;
        messageLinkHistoryRequestId = null;
        messageLinkSearchPages = 0;
        if (channel.id !== activeChannelId || connectionSupervisor.snapshot().subscribedChannelId !== channel.id) {
          selectChannel(channel);
          return;
        }
        const revealed = seekPendingMessageLink();
        if (revealed) renderTimeline({ revealMessageId: developmentChannelRevealMessageId });
      }

      function seekPendingMessageLink(): boolean {
        const link = pendingMessageLink;
        if (!link || link.channelId !== activeChannelId) return false;
        const root = timeline.find(item => item.type === "message" && item.message.id === link.messageId);
        const reply = [...threadReplies.values()].flat().find(message => message.id === link.messageId);
        const threadId = link.threadId ?? reply?.parent_message_id ?? null;
        if (threadId) {
          pendingMessageLink = null;
          pendingThreadRevealMessageId = link.messageId;
          quietlyNavigate(() => openThread(threadId));
          return true;
        }
        if (root?.type === "message") {
          pendingMessageLink = null;
          if (root.message.deleted_at) {
            setConnectionStatus("Meldinga frå lenkja er sletta.");
            const messages = timeline.flatMap(item => item.type === "message" && visibleTimelineMessage(item.message) ? [item.message] : [])
              .sort((a, b) => a.sequence - b.sequence);
            developmentChannelRevealMessageId = messages.find(message => message.sequence >= root.message.sequence)?.id ?? messages.at(-1)?.id ?? null;
          } else developmentChannelRevealMessageId = link.messageId;
          return true;
        }
        if (historyLoading || historyError || messageLinkHistoryRequestId) return false;
        if (!historyHasMore || historyBefore === null || messageLinkSearchPages >= 25
          || (link.sequence !== null && historyBefore <= link.sequence)) {
          pendingMessageLink = null;
          setConnectionStatus("Meldinga frå varselet er ikkje tilgjengeleg i samtalen.");
          return false;
        }
        messageLinkSearchPages += 1;
        historyLoading = true;
        historyError = undefined;
        messageLinkHistoryRequestId = sendCommand("load_recent_messages", {
          channel_id: link.channelId, before: historyBefore, limit: 200
        });
        if (messageLinkHistoryRequestId) {
          messageLinkHistoryRequestIds.add(messageLinkHistoryRequestId);
          startHistoryTimeout(messageLinkHistoryRequestId);
        } else failHistoryLoad("Vent på samband og prøv å laste meldingane igjen.");
        return false;
      }

      function openThreadState(messageId: string): void {
        if (activeChannelId && activeThreadRootId !== messageId) rememberView({ kind: "conversation", channelId: activeChannelId, threadId: messageId });
        persistThreadDraft();
        threadScopeGeneration += 1;
        const wasKnown = threadComposerStates.has(messageId);
        activeThreadRootId = messageId;
        const state = threadComposerState(messageId);
        if (!wasKnown && state && activeChannelId) state.draft = restoreThreadDraft(messageId, activeChannelId);
        composerController.threadReadOnly = false;
        const requestId = sendCommand("load_thread", { root_message_id: messageId });
        developmentThreadLoad = { requestId, rootId: messageId, loading: requestId !== null,
          error: requestId ? undefined : "Tråden kunne ikkje lastast. Kontroller sambandet og prøv igjen." };
        if (developmentPreviewActive) refreshDevelopmentPreview();
      }

      function openThread(messageId: string): void {
        openThreadState(messageId);
        if (developmentPreviewActive) return;
        const state = threadComposerState(messageId);
        threadUploadStatus.textContent = state?.status || "";
        threadUploadStatus.dataset.kind = state?.statusKind || "progress";
        if (!threadPanel.open) {
          threadPanel.showModal();
        }
        threadMessages.innerHTML = '<div class="empty-state"><p>Lastar tråden …</p></div>';
        renderThreadMediaPreviews();
        syncThreadComposer();
      }

      function renderThread({ revealOwn = false } = {}) {
        if (!activeThreadRootId) return;
        if (revealOwn) developmentThreadRevealMessageId = (threadReplies.get(activeThreadRootId) || []).at(-1)?.id ?? null;
        if (developmentPreviewActive) { refreshDevelopmentPreview(); return; }
        const rootItem = timeline.find((item): item is Readonly<{ type: "message"; message: ChatMessage }> => item.type === "message" && item.message.id === activeThreadRootId);
        const root = rootItem?.message
          || threadRoots.get(activeThreadRootId);
        if (!root) return;
        legacyThreadScroll.prepare({ key: `thread:${activeThreadRootId}`,
          messageIds: [root.id, ...(threadReplies.get(activeThreadRootId) ?? []).filter(message => !message.deleted_at).map(message => message.id)],
          loading: developmentThreadLoad?.loading, revealMessageId: revealOwn ? developmentThreadRevealMessageId : null });
        threadForm.hidden = Boolean(root.deleted_at);
        threadMessages.replaceChildren();
        const rootContainer = document.createElement("div");
        rootContainer.className = "thread-root";
        appendMessage(root, rootContainer, false);
        threadMessages.append(rootContainer);
        for (const reply of threadReplies.get(activeThreadRootId) || []) {
          if (!reply.deleted_at) appendMessage(reply, threadMessages, false);
        }
        // The shared viewport controller owns placement and visible read reports.
      }

      function settleThreadAtBottom() {
        const scroll = () => { threadMessages.scrollTop = threadMessages.scrollHeight; };
        scroll();
        requestAnimationFrame(() => {
          scroll();
          requestAnimationFrame(scroll);
        });
        window.setTimeout(scroll, 150);
        threadMessages.querySelectorAll("img").forEach((image) => {
          if (!image.complete) image.addEventListener("load", scroll, { once: true });
        });
        threadMessages.querySelectorAll("video").forEach((video) => {
          if (video.readyState < 1) video.addEventListener("loadedmetadata", scroll, { once: true });
        });
      }

      type ReactionSummary = { count: number; reactedByMe: boolean; userIds: string[] };
      type ServerReaction = Readonly<{ message_id: string; emoji: string; count: number; reacted_by_me: boolean; user_ids?: string[] }>;
      type ReactionChange = Readonly<{ message_id: string; emoji: string; user_id: string; channel_id: string; count: number; added: boolean }>;
      function requestReactionSnapshot(channelId: string): void {
        const requestId = sendCommand("list_channel_reactions", { channel_id: channelId });
        reactionSnapshot = requestId ? { requestId, channelId, dirty: false } : null;
      }
      function replaceChannelReactions(reactions: ReadonlyArray<ServerReaction>): void {
        messageReactions.clear();
        for (const reaction of reactions) {
          if (!messageReactions.has(reaction.message_id)) messageReactions.set(reaction.message_id, new Map());
          const reactionMap = messageReactions.get(reaction.message_id);
          if (!reactionMap) continue;
          reactionMap.set(reaction.emoji, {
            count: reaction.count,
            reactedByMe: reaction.reacted_by_me,
            userIds: reaction.user_ids || []
          });
        }
      }

      function applyReactionChange(change: ReactionChange): void {
        if (reactionSnapshot?.channelId === change.channel_id) reactionSnapshot.dirty = true;
        if (!messageReactions.has(change.message_id)) messageReactions.set(change.message_id, new Map());
        const reactions = messageReactions.get(change.message_id);
        if (!reactions) return;
        const current = reactions.get(change.emoji) || { count: 0, reactedByMe: false, userIds: [] };
        current.count = change.count;
        current.userIds = current.userIds.filter((userId) => userId !== change.user_id);
        if (change.added) current.userIds.push(change.user_id);
        if (change.user_id === currentParticipantId) current.reactedByMe = change.added;
        if (current.count === 0) reactions.delete(change.emoji);
        else reactions.set(change.emoji, current);
        if (reactions.size === 0) messageReactions.delete(change.message_id);
      }

      function reactionButton(messageId: string, emoji: string, reaction: ReactionSummary): HTMLButtonElement {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "reaction-badge";
        button.setAttribute("aria-pressed", String(reaction.reactedByMe));
        button.setAttribute("aria-label", `${emoji}: ${reaction.count} reaksjonar`);
        button.textContent = `${emoji} ${reaction.count}`;
        button.addEventListener("click", () => sendCommand("toggle_message_reaction", {
          message_id: messageId, emoji
        }));
        return button;
      }

      function renderMessageReactions(message: ChatMessage, onPickerToggle: (open: boolean) => void): HTMLElement {
        const bar = document.createElement("div");
        bar.className = "message-reactions sp-message-actions";
        const reactions = messageReactions.get(message.id) || new Map();
        const displayedEmojis = [...reactions.keys()].sort((left, right) => {
          const leftIndex = reactionEmojis.indexOf(left);
          const rightIndex = reactionEmojis.indexOf(right);
          return (leftIndex < 0 ? 999 : leftIndex) - (rightIndex < 0 ? 999 : rightIndex) || left.localeCompare(right);
        });
        for (const emoji of displayedEmojis) {
          const reaction = reactions.get(emoji);
          if (reaction?.count > 0) bar.append(reactionButton(message.id, emoji, reaction));
        }
        const picker = document.createElement("details");
        picker.className = "reaction-picker";
        picker.addEventListener("toggle", () => onPickerToggle?.(picker.open));
        const summary = document.createElement("summary");
        summary.setAttribute("aria-label", "Legg til reaksjon");
        summary.textContent = "😊 +";
        const choices = document.createElement("div");
        for (const emoji of reactionEmojis) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = emoji;
          button.setAttribute("aria-label", `Reager med ${emoji}`);
          button.addEventListener("click", () => {
            sendCommand("toggle_message_reaction", { message_id: message.id, emoji });
            picker.open = false;
          });
          choices.append(button);
        }
        const custom = document.createElement("div");
        custom.className = "reaction-custom";
        const customInput = document.createElement("input");
        customInput.type = "search";
        customInput.maxLength = 32;
        customInput.setAttribute("list", "reaction-emoji-catalog");
        customInput.setAttribute("aria-label", "Søk eller lim inn Unicode-emoji");
        customInput.placeholder = "Søk eller lim inn emoji";
        const customButton = document.createElement("button");
        customButton.type = "button";
        customButton.textContent = "Bruk";
        const submitCustomReaction = () => {
          const emoji = customInput.value.trim();
          if (!emoji) return;
          sendCommand("toggle_message_reaction", { message_id: message.id, emoji });
          picker.open = false;
        };
        customButton.addEventListener("click", submitCustomReaction);
        customInput.addEventListener("keydown", (event) => {
          if (event.key === "Enter") { event.preventDefault(); submitCustomReaction(); }
        });
        custom.append(customInput, customButton);
        choices.append(custom);
        picker.append(summary, choices);
        bar.append(picker);
        return bar;
      }

      function messageHasReactions(messageId: string): boolean {
        return [...(messageReactions.get(messageId)?.values() || [])]
          .some((reaction) => reaction.count > 0);
      }

      function syncMessageReactionDetails(menu: HTMLElement, messageId: string): void {
        const details = menu.querySelector(".message-reaction-details");
        if (!(details instanceof HTMLElement)) return;
        const list = details.querySelector("ul");
        if (!(list instanceof HTMLUListElement)) return;
        list.replaceChildren();
        const reactions = messageReactions.get(messageId) || new Map();
        for (const [emoji, reaction] of reactions) {
          if (reaction.count === 0) continue;
          const names = reaction.userIds.map((userId: string) => userId === currentParticipantId
            ? "Du"
            : (activeProfile(userId)?.display_name || "Ein ven"));
          const item = document.createElement("li");
          item.textContent = `${emoji} ${names.join(", ")}`;
          list.append(item);
        }
        details.hidden = list.childElementCount === 0;
      }

      function placeMessageMenu(card: HTMLElement, footer: HTMLElement, menu: HTMLElement, thread: boolean, messageId: string): void {
        syncMessageReactionDetails(menu, messageId);
        if (messageHasReactions(messageId) || thread) {
          menu.classList.add("footer-menu");
          footer.insertBefore(menu, null);
          return;
        }
        menu.classList.remove("footer-menu");
        card.querySelector(".meta")?.append(menu);
      }

      function patchMessageReactions(messageId: string): boolean {
        const timelineItem = timeline.find((item): item is Readonly<{ type: "message"; message: ChatMessage }> => item.type === "message" && item.message.id === messageId);
        const message = timelineItem?.message
          || threadRoots.get(messageId)
          || [...threadReplies.values()].flat().find((candidate) => candidate.id === messageId);
        if (!message) return false;
        let patched = false;
        for (const container of [messagesEl, threadMessages]) {
          const card = [...container.querySelectorAll("[data-message-id]")]
            .find((candidate): candidate is HTMLElement => candidate instanceof HTMLElement && candidate.dataset.messageId === messageId);
          const reactions = card?.querySelector(".message-reactions");
          if (!card || !(reactions instanceof HTMLElement)) continue;
          const interaction = captureMessageInteraction(container);
          const nextReactions = renderMessageReactions(message, (open) => {
            card.classList.toggle("reaction-picker-requested", open);
          });
          const thread = reactions.querySelector(".thread-link");
          const menu = card.querySelector(".message-menu");
          if (thread instanceof HTMLElement) nextReactions.append(thread);
          if (menu instanceof HTMLElement) placeMessageMenu(card, nextReactions, menu, thread instanceof HTMLElement, messageId);
          reactions.replaceWith(nextReactions);
          restoreMessageInteraction(container, interaction);
          patched = true;
        }
        return patched;
      }

      function visibleTimelineMessage(message: ChatMessage): boolean {
        return !message.deleted_at || (!message.parent_message_id && hasThreadContext(
          threadRoots.has(message.id) ? threadReplies.get(message.id) ?? [] : undefined,
          threadSummaries.get(message.id)?.reply_count ?? 0));
      }

      function appendMessage(message: ChatMessage, target: HTMLElement = messagesEl, includeThread: boolean = true): void {
        if (message.deleted_at && includeThread) {
          const wrapper = document.createElement("div");
          wrapper.dataset.messageId = message.id;
          wrapper.dataset.messageSequence = String(message.sequence);
          const thread = document.createElement("button");
          thread.type = "button";
          thread.textContent = "Opne tråd";
          thread.addEventListener("click", () => openThread(message.id));
          wrapper.append(thread);
          target.append(wrapper);
          return;
        }
        const wrapper = document.createElement("article");
        wrapper.className = "message sp-message";
        wrapper.dataset.messageId = message.id;
        wrapper.dataset.messageSequence = String(message.sequence);

        const meta = document.createElement("div");
        meta.className = "meta sp-message-meta";
        const metaText = document.createElement("span");
        metaText.className = "message-meta-text";
        const sender = message.sender_id === currentParticipantId
          ? "Du"
          : (message.sender_display_name || "Ein ven");
        const senderLabel = document.createElement("span");
        senderLabel.textContent = sender;
        senderLabel.dataset.profileUserId = message.sender_id;
        appendProfileStatus(senderLabel, message.sender_id);
        metaText.append(senderLabel);
        const sentAt = new Date(message.sent_at);
        let timestampTooltip: HTMLSpanElement | null = null;
        if (!Number.isNaN(sentAt.valueOf())) {
          const timestamp = document.createElement("time");
          const fullTimestamp = sentAt.toLocaleString(["nn-NO", "nb-NO"], { dateStyle: "full", timeStyle: "medium" });
          timestamp.dateTime = sentAt.toISOString();
          timestamp.title = fullTimestamp;
          timestamp.textContent = ` · ${formatMessageTimestamp(sentAt)}`;
          timestamp.tabIndex = 0;
          timestamp.setAttribute("role", "button");
          timestamp.setAttribute("aria-label", `Sendt ${fullTimestamp}. Trykk for å vise eller skjule tidspunktet.`);
          timestamp.setAttribute("aria-expanded", "false");
          timestampTooltip = document.createElement("span");
          timestampTooltip.className = "message-time-tooltip";
          timestampTooltip.id = `message-time-${message.id}`;
          timestampTooltip.setAttribute("role", "tooltip");
          timestampTooltip.textContent = fullTimestamp;
          timestamp.setAttribute("aria-describedby", timestampTooltip.id);
          const toggleTimestamp = () => {
            const open = wrapper.dataset.timeOpen !== "true";
            if (open) wrapper.dataset.timeOpen = "true";
            else {
              delete wrapper.dataset.timeOpen;
              timestamp.blur();
            }
            timestamp.setAttribute("aria-expanded", String(open));
          };
          timestamp.addEventListener("click", toggleTimestamp);
          timestamp.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            toggleTimestamp();
          });
          timestamp.addEventListener("blur", () => {
            delete wrapper.dataset.timeOpen;
            timestamp.setAttribute("aria-expanded", "false");
          });
          metaText.append(timestamp);
        }
        if (message.deleted_at) {
          const deleted = document.createElement("small");
          deleted.textContent = " · sletta";
          deleted.title = new Date(message.deleted_at).toLocaleString();
          metaText.append(deleted);
        } else if (message.edited_at) {
          const edited = document.createElement("small");
          edited.textContent = " · redigert";
          edited.title = new Date(message.edited_at).toLocaleString();
          metaText.append(edited);
        }
        meta.append(metaText);

        const body = document.createElement("div");
        if (message.deleted_at) {
          body.className = "rendered message-tombstone sp-message-body";
          body.textContent = "Meldinga er sletta.";
        } else if (renderMode === "raw") {
          body.className = "sp-message-body";
          const pre = document.createElement("pre");
          pre.className = "raw-body";
          pre.textContent = message.body;
          body.append(pre);
        } else {
          body.className = "rendered sp-message-body";
          renderMessageBody(message.body, body);
        }

        wrapper.append(meta, body);
        if (timestampTooltip) wrapper.append(timestampTooltip);
        let footer = null;
        if (!message.deleted_at) {
          footer = renderMessageReactions(message, (open) => {
            wrapper.classList.toggle("reaction-picker-requested", open);
          });
          wrapper.append(footer);
        }
        const summary = threadSummaries.get(message.id);
        const replyCount = summary?.reply_count || 0;
        let thread = null;
        if (includeThread && !message.parent_message_id && replyCount > 0) {
          if (!footer) {
            footer = document.createElement("div");
            footer.className = "message-reactions sp-message-actions";
            wrapper.append(footer);
          }
          thread = document.createElement("button");
          thread.type = "button";
          thread.className = "thread-link";
          thread.textContent = replyCount === 0 ? "🧵" : `🧵 ${replyCount}`;
          const unreadCount = summary?.unread_count ?? 0;
          if (unreadCount > 0) thread.textContent += ` · ${unreadCount}`;
          thread.title = replyCount === 0 ? "Start ein tråd" : `${replyCount} svar${unreadCount > 0 ? `, ${unreadCount} uleste` : ""}`;
          thread.setAttribute("aria-label", replyCount === 0 ? "Start ein tråd" : `Opne tråd med ${replyCount} svar`);
          thread.addEventListener("click", () => openThread(message.id));
          footer.append(thread);
        }
        if (!message.deleted_at) {
          const menu = document.createElement("details");
          menu.className = "message-menu";
          const menuSummary = document.createElement("summary");
          menuSummary.textContent = "…";
          menuSummary.setAttribute("aria-label", "Fleire handlingar for meldinga");
          const menuItems = document.createElement("div");
          const reactionDetails = document.createElement("section");
          reactionDetails.className = "message-reaction-details";
          reactionDetails.hidden = true;
          const reactionHeading = document.createElement("strong");
          reactionHeading.textContent = "Reaksjonar";
          const reactionNames = document.createElement("ul");
          reactionDetails.append(reactionHeading, reactionNames);
          menuItems.append(reactionDetails);
          const addReaction = document.createElement("button");
          addReaction.type = "button";
          addReaction.textContent = "Legg til reaksjon";
          addReaction.addEventListener("click", () => {
            menu.open = false;
            const picker = wrapper.querySelector(".reaction-picker");
            if (!(picker instanceof HTMLDetailsElement)) return;
            wrapper.classList.add("reaction-picker-requested");
            picker.open = true;
            picker.querySelector("summary")?.focus({ preventScroll: true });
          });
          menuItems.append(addReaction);
          if (includeThread && !message.parent_message_id) {
            const openThreadButton = document.createElement("button");
            openThreadButton.type = "button";
            openThreadButton.textContent = replyCount === 0 ? "Start tråd" : "Opne tråd";
            openThreadButton.addEventListener("click", () => {
              menu.open = false;
              openThread(message.id);
            });
            menuItems.append(openThreadButton);
          }
          if (message.sender_id === currentParticipantId) {
            const edit = document.createElement("button");
            edit.type = "button";
            edit.textContent = "Rediger";
            edit.addEventListener("click", () => {
              menu.open = false;
            const editor = document.createElement("form");
            editor.className = "message-editor";
            const input = document.createElement("textarea");
            const mediaTokenPattern = /\[\[media:[0-9a-f-]{36}\|[^|\]]+\|[^\]]*\]\]/gi;
            const mediaTokens = message.body.match(mediaTokenPattern) || [];
            input.value = message.body.replace(mediaTokenPattern, "").trim();
            input.setAttribute("aria-label", "Rediger melding");
            const controls = document.createElement("div");
            const cancel = document.createElement("button");
            cancel.type = "button";
            cancel.textContent = "Avbryt";
            const save = document.createElement("button");
            save.type = "submit";
            save.textContent = "Lagre";
            controls.append(cancel, save);
            editor.append(input, controls);
            body.hidden = true;
            menu.hidden = true;
            wrapper.insertBefore(editor, wrapper.querySelector(".message-reactions"));
            cancel.addEventListener("click", () => { editor.remove(); body.hidden = false; menu.hidden = false; });
            editor.addEventListener("submit", (event) => {
              event.preventDefault();
              const value = input.value.trim();
              const updatedBody = [value, ...mediaTokens].filter(Boolean).join("\n");
              if (!updatedBody || updatedBody === message.body) { cancel.click(); return; }
              sendCommand("edit_message", { message_id: message.id, body: updatedBody });
              cancel.click();
            });
            input.focus();
          });
            const remove = document.createElement("button");
            remove.type = "button";
            remove.textContent = "Slett";
            remove.addEventListener("click", () => {
              if (window.confirm("Vil du slette meldinga? Eventuelle svar i tråden blir verande.")) {
                sendCommand("delete_message", { message_id: message.id });
              }
            });
            menuItems.append(edit, remove);
          }
          menu.append(menuSummary, menuItems);
          if (footer) placeMessageMenu(wrapper, footer, menu, thread !== null, message.id);
        }
        target.append(wrapper);
      }

      function formatMessageTimestamp(sentAt: Date, now: Date = new Date()): string {
        const sameDay = sentAt.getFullYear() === now.getFullYear()
          && sentAt.getMonth() === now.getMonth()
          && sentAt.getDate() === now.getDate();
        if (sameDay) return sentAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
        if (sentAt.getFullYear() !== now.getFullYear()) options.year = "numeric";
        return sentAt.toLocaleString([], options);
      }

      function renderSystem(text: string): void {
        pushSystem(text);
      }

      function appendSystem(text: string): void {
        const line = document.createElement("div");
        line.className = "system";
        line.textContent = text;
        messagesEl.append(line);
      }

      sessionController.start().catch(() => sessionController.schedule(30));
      connectionSupervisor.start();
      const invitationFromUrl = new URL(window.location.href).searchParams.get("invite");
      if (invitationFromUrl) {
        invitationToken.value = window.location.href;
        onboardingNotice.textContent = "Du er invitert til ein vennekrets. Trykk «Bli med» for å godta.";
        updateOnboardingButtons();
      }

      let pendingInvitationChannel: string | null = null;
      let pendingReferenceJoin: (() => boolean) | null = null;

      function renderMessageBody(source: string, target: HTMLElement): void {
        const token = /\[\[media:([0-9a-f-]{36})\|([^|\]]+)\|([^\]]*)\]\]/gi;
        const attachments: Array<{ id: string; contentType: string; name: string }> = [];
        const invitations: string[] = [];
        const withoutInvitations = source.replace(/\[\[invite:([A-Za-z0-9_-]{32,128})\]\]/g, (_match: string, invitationToken: string) => {
          invitations.push(invitationToken);
          return "";
        });
        const text = withoutInvitations.replace(token, (_match: string, id: string, contentType: string, encodedName: string) => {
          let name = "media";
          try { name = decodeURIComponent(encodedName || "media"); } catch (_) {}
          attachments.push({ id, contentType, name });
          return "";
        }).trim();
        if (text) renderMarkdown(text, target);
        invitations.forEach((invitationToken) => renderInvitationCard(invitationToken, target));
        attachments.forEach((media) => {
          const figure = document.createElement("figure");
          figure.className = "message-media";
          const participant = new URL(window.location.href).searchParams.get("participant");
          const authQuery = participant ? `?participant=${encodeURIComponent(participant)}` : "";
          if (!media.contentType.startsWith("image/") && !media.contentType.startsWith("video/")) {
            const caption = document.createElement("figcaption");
            caption.textContent = media.name;
            const download = document.createElement("a");
            download.href = `/api/v1/media/${media.id}/download${authQuery}`;
            // The server supplies the normalized filename and typed extension.
            download.download = "";
            download.textContent = "Last ned vedlegget";
            download.setAttribute("aria-label", `Last ned ${media.name}`);
            download.target = "_blank";
            download.rel = "noopener noreferrer";
            figure.append(caption, download);
            target.append(figure);
            return;
          }
          const element = media.contentType.startsWith("video/") ? document.createElement("video") : document.createElement("img");
          const originalUrl = `/api/v1/media/${media.id}${authQuery}`;
          element.src = media.contentType.startsWith("image/")
            ? `/api/v1/media/${media.id}/preview${authQuery}`
            : originalUrl;
          if (element instanceof HTMLVideoElement) { element.controls = true; element.preload = "metadata"; }
          else {
            element.alt = media.name;
            element.loading = "lazy";
            element.tabIndex = 0;
            element.setAttribute("role", "button");
            element.setAttribute("aria-label", `Vis ${media.name} i full storleik`);
            const open = () => openMediaLightbox(originalUrl, media.name);
            element.addEventListener("click", open);
            element.addEventListener("keydown", (event) => {
              if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
            });
          }
          const caption = document.createElement("figcaption");
          caption.textContent = media.name;
          const original = document.createElement("a");
          original.href = originalUrl;
          original.textContent = "Vis i full storleik";
          original.target = "_blank";
          original.rel = "noopener noreferrer";
          figure.append(element, caption, original);
          target.append(figure);
        });
      }

      function renderInvitationCard(token: string, target: HTMLElement): void {
        const card = document.createElement("section");
        card.className = "invitation-card";
        card.dataset.invitationToken = token;
        card.innerHTML = "<p>Lastar invitasjonen …</p>";
        target.append(card);
        requestInvitationInspection(token);
      }

      function refreshInvalidatedInvitationInspection(token: string): boolean {
        if (!invalidatedInvitationInspections.delete(token)) return false;
        invitationInspectionCache.delete(token);
        requestInvitationInspection(token, true);
        return true;
      }

      function requestInvitationInspection(token: string, force: boolean = false): void {
        const cached = invitationInspectionCache.get(token);
        if (cached?.status === "pending") {
          if (force) invalidatedInvitationInspections.add(token);
          return;
        }
        if (cached?.status === "missing" || (!force && cached?.status === "failed")) {
          if (cached.message) showInvitationError(token, cached.message);
          return;
        }
        if (!force && cached?.status === "resolved") {
          updateInvitationCards(token, cached.invitation);
          return;
        }
        const requestId = sendCommand("inspect_invitation", { token });
        if (!requestId) {
          showInvitationError(token, "Invitasjonen kan ikkje hentast medan sambandet er borte.");
          return;
        }
        invitationInspectionCache.set(token, { status: "pending" });
        invitationCards.update(token, { loading: true, error: undefined });
        pendingInvitationInspections.set(requestId, token);
      }

      function refreshVisibleInvitationCards() {
        if (document.visibilityState === "hidden") return;
        const tokens = new Set([
          ...invitationCards.visibleTokens(),
          ...[...document.querySelectorAll(".invitation-card:not([data-react-invitation])")]
            .filter((card): card is HTMLElement => card instanceof HTMLElement)
            .map((card) => card.dataset.invitationToken)
            .filter((token): token is string => typeof token === "string")
        ]);
        [...tokens].slice(0, 20).forEach((token) => requestInvitationInspection(token, true));
      }

      function updateInvitationCards(token: string, invitation: Invitation): void {
        invitationCards.update(token, { invitation, accepted: invitation.response === "accepted", loading: false, missing: false });
        document.querySelectorAll(".invitation-card:not([data-react-invitation])").forEach((card) => {
          if (!(card instanceof HTMLElement)) return;
          if (card.dataset.invitationToken !== token) return;
          const accepted = invitation.response === "accepted";
          const declined = invitation.response === "declined";
          const authoredByMe = invitation.invited_by === currentParticipantId;
          const targetName = invitation.channel_name ? `kanalen ${invitation.channel_name}` : `vennekretsen ${invitation.circle_name}`;
          card.classList.toggle("declined", declined);
          card.removeAttribute("aria-busy");
          card.replaceChildren();
          const heading = document.createElement("h4");
          heading.textContent = `Invitasjon til ${targetName}`;
          const detail = document.createElement("p");
          if (authoredByMe) {
            const responses = [];
            if (invitation.accepted_count > 0) responses.push(`${invitation.accepted_count} har godteke`);
            if (invitation.declined_count > 0) responses.push(`${invitation.declined_count} har avvist`);
            detail.textContent = responses.length > 0
              ? `Du sende invitasjonen. ${responses.join(", ")}.`
              : "Du sende invitasjonen. Ventar på svar.";
          } else {
            detail.textContent = accepted ? "Du har godteke invitasjonen." : `${invitation.invited_by_name} har invitert deg.`;
          }
          card.append(heading, detail);
          if (!accepted && !authoredByMe) {
            const actions = document.createElement("div"); actions.className = "invitation-actions";
            const accept = document.createElement("button"); accept.type = "button"; accept.textContent = declined ? "Godta likevel" : "Godta";
            accept.addEventListener("click", () => respondToInvitation(token, "accept_invitation", "Godtek invitasjonen …"));
            const decline = document.createElement("button"); decline.type = "button"; decline.textContent = "Avvis"; decline.disabled = declined;
            decline.addEventListener("click", () => respondToInvitation(token, "decline_invitation", "Avviser invitasjonen …"));
            actions.append(accept, decline); card.append(actions);
          }
        });
      }

      function respondToInvitation(token: string, command: "accept_invitation" | "decline_invitation", pendingText: string): void {
        if (invitationCards.get(token).pending) return;
        const requestId = sendCommand(command, { token });
        if (!requestId) {
          showInvitationError(token, "Vent til sambandet er tilbake, og prøv igjen.");
          return;
        }
        pendingInvitationResponses.set(requestId, { token, command });
        invitationCards.update(token, { pending: command, error: undefined });
        document.querySelectorAll(".invitation-card:not([data-react-invitation])").forEach((card) => {
          if (!(card instanceof HTMLElement)) return;
          if (card.dataset.invitationToken !== token) return;
          card.setAttribute("aria-busy", "true");
          const detail = card.querySelector("p");
          if (detail) detail.textContent = pendingText;
          card.querySelectorAll(".invitation-actions button").forEach((button) => { if (button instanceof HTMLButtonElement) button.disabled = true; });
        });
      }

      function showInvitationError(token: string, message: string): void {
        invitationCards.update(token, { loading: false, pending: undefined, error: message,
          missing: invitationInspectionCache.get(token)?.status === "missing" });
        document.querySelectorAll(".invitation-card:not([data-react-invitation])").forEach((card) => {
          if (!(card instanceof HTMLElement)) return;
          if (card.dataset.invitationToken !== token) return;
          card.removeAttribute("aria-busy");
          const detail = card.querySelector("p");
          if (detail) detail.textContent = message;
          detail?.setAttribute("role", "alert");
          card.querySelectorAll(".invitation-actions button").forEach((button) => { if (button instanceof HTMLButtonElement) button.disabled = false; });
        });
      }

      function markInvitationAccepted(token: string): void {
        invitationCards.update(token, { accepted: true, loading: false, pending: undefined, error: undefined });
        const cached = invitationInspectionCache.get(token);
        if (cached?.status === "resolved") invitationInspectionCache.set(token, {
          status: "resolved", invitation: { ...cached.invitation, response: "accepted" }
        });
        document.querySelectorAll(".invitation-card:not([data-react-invitation])").forEach((card) => {
          if (!(card instanceof HTMLElement)) return;
          if (card.dataset.invitationToken !== token) return;
          card.removeAttribute("aria-busy");
          card.classList.remove("declined");
          const detail = card.querySelector("p");
          if (detail) detail.textContent = "Du har godteke invitasjonen.";
          card.querySelector(".invitation-actions")?.remove();
        });
      }

      function openMediaLightbox(url: string, name: string): void {
        mediaLightboxImage.src = url;
        mediaLightboxImage.alt = name;
        mediaLightboxCaption.textContent = name;
        mediaLightbox.showModal();
      }

      function renderMarkdown(source: string, target: HTMLElement): void {
        const lines = source.replace(/\r\n/g, "\n").split("\n");
        let paragraph: string[] = [];
        let list: { kind: "ol" | "ul"; element: HTMLOListElement | HTMLUListElement } | null = null;
        let inFence = false;
        let fenceLanguage = "";
        let fenceLines: string[] = [];

        const flushParagraph = () => {
          if (paragraph.length === 0) {
            return;
          }
          const p = document.createElement("p");
          appendInline(p, paragraph.join(" "));
          target.append(p);
          paragraph = [];
        };

        const flushList = () => {
          if (!list) {
            return;
          }
          target.append(list.element);
          list = null;
        };

        const flushFence = () => {
          const code = fenceLines.join("\n");
          if (fenceLanguage.toLowerCase() === "mermaid") {
            const shell = document.createElement("div");
            shell.className = "mermaid-shell";
            const diagram = document.createElement("div");
            diagram.className = "mermaid";
            diagram.textContent = code;
            shell.append(diagram);
            target.append(shell);
          } else {
            const pre = document.createElement("pre");
            const codeEl = document.createElement("code");
            if (fenceLanguage) {
              codeEl.dataset.language = fenceLanguage;
            }
            codeEl.textContent = code;
            pre.append(codeEl);
            target.append(pre);
          }
          inFence = false;
          fenceLanguage = "";
          fenceLines = [];
        };

        for (const line of lines) {
          const fence = line.match(/^```([A-Za-z0-9_-]+)?\s*$/);
          if (fence) {
            if (inFence) {
              flushFence();
            } else {
              flushParagraph();
              flushList();
              inFence = true;
              fenceLanguage = fence[1] || "";
              fenceLines = [];
            }
            continue;
          }

          if (inFence) {
            fenceLines.push(line);
            continue;
          }

          if (/^\s*$/.test(line)) {
            flushParagraph();
            flushList();
            continue;
          }

          const heading = line.match(/^(#{1,3})\s+(.+)$/);
          if (heading) {
            flushParagraph();
            flushList();
            const marker = heading[1];
            const content = heading[2];
            if (!marker || !content) continue;
            const level = String(marker.length);
            const h = document.createElement(`h${level}`);
            appendInline(h, content);
            target.append(h);
            continue;
          }

          const quote = line.match(/^>\s?(.+)$/);
          if (quote) {
            flushParagraph();
            flushList();
            const blockquote = document.createElement("blockquote");
            const content = quote[1];
            if (content) appendInline(blockquote, content);
            target.append(blockquote);
            continue;
          }

          const unordered = line.match(/^\s*[-*]\s+(.+)$/);
          const ordered = line.match(/^\s*\d+\.\s+(.+)$/);
          if (unordered || ordered) {
            const match = unordered ?? ordered;
            if (!match) continue;
            flushParagraph();
            const kind = ordered ? "ol" : "ul";
            let listElement: HTMLOListElement | HTMLUListElement;
            const currentList = list;
            if (!currentList || currentList.kind !== kind) {
              flushList();
              const nextList: { kind: "ol" | "ul"; element: HTMLOListElement | HTMLUListElement } = { kind, element: document.createElement(kind) };
              list = nextList;
              listElement = nextList.element;
            } else {
              listElement = currentList.element;
            }
            const li = document.createElement("li");
            const content = match[1];
            if (content) appendInline(li, content);
            listElement.append(li);
            continue;
          }

          flushList();
          paragraph.push(line.trim());
        }

        if (inFence) {
          flushFence();
        }
        flushParagraph();
        flushList();
      }

      function appendInline(parent: HTMLElement, text: string): void {
        const parts = text.split(/(`[^`]+`)/g);
        for (const part of parts) {
          if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
            const code = document.createElement("code");
            code.textContent = part.slice(1, -1);
            parent.append(code);
          } else if (part.length > 0) {
            appendLinkedText(parent, part);
          }
        }
      }

      function appendLinkedText(parent: HTMLElement, text: string): void {
        const urlPattern = /https?:\/\/[^\s<>]+/gi;
        let offset = 0;
        for (const match of text.matchAll(urlPattern)) {
          const start = match.index ?? 0;
          if (start > offset) parent.append(document.createTextNode(text.slice(offset, start)));
          let href = match[0];
          let suffix = "";
          while (/[),.!?:;\]}]$/.test(href)) {
            suffix = href.slice(-1) + suffix;
            href = href.slice(0, -1);
          }
          const link = document.createElement("a");
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.referrerPolicy = "no-referrer";
          link.title = href;
          link.textContent = readableLinkLabel(href);
          parent.append(link);
          if (suffix) parent.append(document.createTextNode(suffix));
          offset = start + match[0].length;
        }
        if (offset < text.length) parent.append(document.createTextNode(text.slice(offset)));
      }

      function readableLinkLabel(href: string): string {
        try {
          const url = new URL(href);
          const host = url.hostname.replace(/^www\./i, "");
          const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
          const label = `${host}${path}`;
          return label.length > 72 ? `${label.slice(0, 69)}…` : label;
        } catch (_) {
          return href.length > 72 ? `${href.slice(0, 69)}…` : href;
        }
      }

      async function renderMermaidDiagrams(root: ParentNode = messagesEl) {
        if (renderMode !== "view") {
          return;
        }
        const diagrams = [...root.querySelectorAll(".mermaid")].filter((diagram): diagram is HTMLElement => diagram instanceof HTMLElement);
        if (diagrams.length === 0) return;
        if (mermaidPromise === null) {
          mermaidPromise = import("mermaid").then((module: unknown) => {
            if (!isRecord(module)) throw new Error("Mermaid-modulen manglar standardeksport");
            const api = module.default;
            if (!isMermaidApi(api)) throw new Error("Mermaid-modulen har ugyldig API");
            api.initialize({
              startOnLoad: false,
              securityLevel: "strict",
              theme: window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default"
            });
            return api;
          });
        }
        let mermaid;
        try {
          mermaid = await mermaidPromise;
        } catch (_) {
          diagrams.forEach((diagram) => { diagram.textContent = "Diagrammet kunne ikkje lastast."; });
          return;
        }
        for (const diagram of diagrams) {
          if (diagram.dataset.rendered) {
            continue;
          }
          diagram.dataset.rendered = "true";
          try {
            await mermaid.run({ nodes: [diagram] });
          } catch (error) {
            diagram.textContent = `Mermaid-feil: ${errorMessage(error)}`;
          }
        }
      }

      // The existing application is initialized exactly once above. Only this
      // local opt-in presentation subscribes to it; it owns no socket or state.
      if (shouldMountReactInterface(window.location)) {
        void import("./ui/react/development-preview").then(({ mountDevelopmentPreview }) => {
          developmentPreviewActive = true;
          legacyChannelScroll.viewportRef(null);
          legacyThreadScroll.viewportRef(null);
          const preview = mountDevelopmentPreview({
            advanced: createAdvancedHost({
              agents: agentsApi, integrations: integrationsApi, processes: processesApi,
              channels: () => knownChannels, circles: () => knownCircles,
              capabilities: () => availableClientFeatures
            }),
            imageGeneration,
            loadPersonCard,
            personalSpace,
            channelWork: new ChannelWorkApi(http),
            channelEvents,
            async uploadEventImage(channelId, file, progress) {
              const response = await postMediaFile(channelId, file, file.name || "arrangement.png", progress);
              if (!response.ok) throw new Error(await uploadFailureMessage(response, file.name || "biletet"));
              const media = mediaFromUpload(await response.json());
              if (!media || !media.content_type.startsWith("image/")) throw new Error("Opplastinga gav ikkje eit gyldig bilete.");
              return media.id;
            },
            channelTopics,
            channelReferences,
            async joinReferencedChannel(channelId, admitted) {
              let requestId: string | null = null;
              try {
                await communityRequests.request("membership_joined", () => {
                  if (!admitted()) return null;
                  requestId = sendCommand("join_channel", { channel: { type: "id", value: channelId } });
                  if (requestId) referenceJoinIntents.set(requestId, admitted);
                  return requestId;
                });
              } finally { if (requestId) referenceJoinIntents.delete(requestId); }
            },
            openPersonalSpace,
            chatAgents: circleChatAgentsApi,
            agentLocations: agentLocationApi,
            threadPreviews,
            agentPlaceLookup,
            agentGeoapifyRoll,
            accountEpoch: () => accountGeneration,
            processPilot: processPilotApi,
            workItems: workItemsApi,
            appUpdate,
            viewHistory,
            favorites: favoriteCircles,
            async markAllRead(owner) {
              const generation = accountGeneration;
              const admitted = () => generation === accountGeneration && currentParticipantId === owner;
              const through = new Map(knownChannels.map(channel => [channel.id, channel.latest_sequence]));
              await http.empty("/api/v1/me/mark-all-read", {
                method: "POST", headers: { "Content-Type": "application/json", "x-sproyt-account": owner },
                body: JSON.stringify(Object.fromEntries(through)), signal: AbortSignal.timeout(20_000)
              }, admitted);
              if (!admitted()) return;
              for (const channel of knownChannels) {
                const limit = through.get(channel.id);
                if (limit === undefined) continue;
                channel.last_read_sequence = Math.max(channel.last_read_sequence, limit);
                if (channel.latest_sequence <= limit) channel.has_unread_thread_replies = false;
              }
              renderChannels();
              sendCommand("list_my_channels");
              requestThreadSummaries();
            },
            managementTarget: () => managementTarget,
            navigateView,
            openRecentView: target => {
              viewHistory.capture(captureViewPositions());
              viewHistory.openRecent(target); applyView(target, true);
            },
            backFromManagement,
            navigationNotice: () => navigationNotice,
            recoverLegacyDraft: () => {
              if (activeChannelId && !(activeThreadRootId ? threadComposerState()?.draft : channelComposer.draft) && window.confirm("Denne nettlesaren har eit eldre utkast utan kontomerking. Det kan tilhøyre ein annan konto. Vil du hente det til denne kontoen?")) {
                const rootId = activeThreadRootId;
                navigation.recoverLegacyDraft(activeChannelId, rootId);
                if (rootId) { const state = threadComposerState(rootId); if (state) state.draft = navigation.restoreThreadDraft(activeChannelId, rootId); syncThreadComposer(); }
                else restoreActiveDraft();
                refreshDevelopmentPreview();
              }
            },
            hasLegacyDraft: () => !!activeChannelId && !(activeThreadRootId ? threadComposerState()?.draft : channelComposer.draft) && navigation.hasLegacyDraft(activeChannelId, activeThreadRootId),
            shares,
            processPilotIdentity: () => currentParticipantId ?? "",
            openImageGeneration: () => imageGeneration.open(),
            legacyContainer: sproytApp,
            runtime: applicationRuntime,
            snapshot: getConversationSnapshot,
            retryThreadSummaries: () => requestThreadSummaries(),
            theme: () => themeMode,
            setTheme: chooseThemeMode,
            renderMode: () => renderMode,
            setRenderMode: mode => { setRenderMode(mode); refreshDevelopmentPreview(); },
            settings: {
              profile: () => activeProfile(currentParticipantId),
              avatars,
              emoji: personalEmoji,
              profileFor: userId => activeProfile(userId),
              saveName: name => savePreviewProfile("profile_updated", () => sendCommand("update_profile", { display_name: name })),
              saveStatus: (text, emoji, expires_at) => savePreviewProfile("status_updated", () => sendCommand("set_status", { text, emoji, expires_at })),
              loadStatuses: () => savedStatusesApi.list(),
              removeStatus: status => savedStatusesApi.remove(status),
              loadNotifications: () => notificationsApi.get(),
              saveNotifications: async preferences => { await notificationsApi.save(preferences); await loadNotificationSettings(); window.dispatchEvent(new Event("sproyt:push-settings-changed")); },
              enablePush: async publicKey => { await registerBrowserPush(publicKey); await loadNotificationSettings(); },
              deviceRegistered: async () => {
                const subscription = await browserPushSubscription();
                return !!subscription && notificationsApi.checkPush(subscription.endpoint, () => true);
              }
            },
            deviceInstall,
            checkDevicePush: (owner, isCurrent) => {
              const admitted = () => isCurrent() && currentParticipantId === owner;
              const supported = "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
              return devicePushStatus({ supported, permission: supported ? Notification.permission : "unsupported", admitted,
                settings: () => notificationsApi.get(admitted),
                subscription: browserPushSubscription,
                registered: endpoint => notificationsApi.checkPush(endpoint, admitted)
              });
            },
            community: createCommunityHost({
              http,
              requests: communityRequests, send: sendCommand, openDirect: openDirectChannel,
              openDirectForDelivery: userId => {
                const requestId = openDirectChannel(userId);
                if (requestId) {
                  deliveryDirectRequests.add(requestId);
                  while (deliveryDirectRequests.size > 64) deliveryDirectRequests.delete(deliveryDirectRequests.values().next().value!);
                }
                return requestId;
              },
              selfId: () => currentParticipantId, channels: () => knownChannels, circles: () => knownCircles,
              slugify, channelSlug: scopedCircleChannelSlug, invitationToken: invitationValueToToken,
              enrollment: enrollmentApi, chatAgents: circleChatAgentsApi, agentMemory: agentMemoryApi, circleEmojis,
              circleProcesses: new CircleProcessApi(http)
            }),
            inboxState: () => ({
              channels: knownChannels,
              directoryReady: directoryChannelsLoaded, directoryError,
              mentions: knownMentions,
              mentionsReady, mentionsError,
              tasks: knownTasks,
              tasksReady, tasksError,
              participantId: currentParticipantId,
              circleNames: Object.fromEntries([...knownCircles].map(([id, circle]) => [id, circle.name])),
              directTitles: Object.fromEntries(knownChannels.filter(channel => channel.is_direct).map(channel => [channel.id, directChannelLabel(channel)]))
            }),
            load: kind => runPreviewInboxRequest(kind === "mentions" ? "mentions_listed" : "tasks_listed",
              () => sendCommand(kind === "mentions" ? "list_mentions" : "list_tasks")),
            openChannel: channelId => navigateView({ kind: "conversation", channelId }),
            openMentionSource: mention => {
              persistActiveDraft();
              persistThreadDraft();
              navigateToMessage({ channelId: mention.message.channel_id, messageId: mention.message.id,
                sequence: mention.message.sequence, threadId: mention.message.parent_message_id });
            },
            openTaskSource: task => navigateToMessage({ channelId: task.channel_id,
              messageId: task.source_message_id, sequence: null, threadId: null }),
            markMentionRead: messageId => runPreviewInboxRequest("mention_read",
              () => sendCommand("mark_mention_read", { message_id: messageId })),
            createTask: ({ sourceMessageId, title, processLinkId }) => {
              if (!currentParticipantId) return Promise.reject(new Error("Profilen er ikkje klar enno. Vent litt og prøv igjen."));
              return runPreviewInboxRequest("task_created", () => sendCommand("create_task", {
                source_message_id: sourceMessageId,
                assignee_id: currentParticipantId!,
                title,
                process_link_id: processLinkId
              }));
            },
            setTaskDone: (taskId, done) => runPreviewInboxRequest("task_updated",
              () => sendCommand("set_task_done", { task_id: taskId, done })),
            managementCapabilities: () => availableClientFeatures,
            setChannelNotifications: (channelId, enabled) => { void setChannelNotifications(channelId, enabled); },
            reauthenticateNow,
            select: (channelId) => {
              const channel = knownChannels.find(item => item.id === channelId);
              if (channel) selectChannel(channel);
            },
            search: (query) => { conversationQuery = query; },
            openThread: openThreadState,
            closeThread: closeThreadState,
            loadOlder: loadOlderHistory,
            retryHistory,
            retryDirectory: () => { directoryError = ""; sendCommand("list_my_channels"); sendCommand("list_my_circles"); refreshDevelopmentPreview(); },
            retryConnection,
            connectionHealth: () => {
              const connection = connectionSupervisor.snapshot();
              return connectionPresentation({ ...connection, connected: connection.connected && applicationStore.snapshot.connection.connected }, {
                online: navigator.onLine, authenticationRequired: applicationStore.snapshot.session.reauthenticationRequired,
                retrying: manualRecoveryPending, detail: applicationStore.snapshot.connection.status
              });
            },
            acknowledgeVisible,
            isOwnMessage: (message) => message.sender_id === currentParticipantId,
            takeScrollIntent: () => {
              const intent = {
                channelRevealMessageId: developmentChannelRevealMessageId,
                threadRevealMessageId: developmentThreadRevealMessageId
              };
              developmentChannelRevealMessageId = null;
              developmentThreadRevealMessageId = null;
              return intent;
            },
            messageStatus: (message) => {
              if (message.sender_id !== currentParticipantId) return message.edited_at ? "Redigert" : undefined;
              const pending = message.parent_message_id
                ? [...pendingThreadReplies.values()].find(item => item.channelId === message.channel_id
                  && item.rootId === message.parent_message_id && item.body === message.body)
                : [...pendingMessages.values()].find(item => item.channelId === message.channel_id && item.body === message.body);
              if (pending) return "Sender …";
              const uncertain = message.parent_message_id
                ? [...uncertainThreadReplies.values()].find(item => item.channelId === message.channel_id
                  && item.rootId === message.parent_message_id && item.body === message.body)
                : [...uncertainMessages.values()].find(item => item.channelId === message.channel_id && item.body === message.body);
              if (uncertain) return "Kontrollerer levering …";
              return message.edited_at ? "Sendt · Redigert" : "Sendt";
            },
            invitations: invitationCards,
            threadLoad: () => developmentThreadLoad?.rootId === activeThreadRootId
              ? developmentThreadLoad : { loading: false },
            reactions: (messageId) => [...(messageReactions.get(messageId) ?? [])].map(([emoji, reaction]) => ({
              emoji, count: reaction.count, reactedByMe: reaction.reactedByMe,
              names: reaction.userIds.map(userId => userId === currentParticipantId ? "Du" : activeProfile(userId)?.display_name || "Ein ven")
            })),
            emoji: personalEmoji,
            circleEmojis,
            reactionError: (messageId) => developmentReactionErrors.get(messageId),
            toggleReaction: (messageId, emoji) => {
              developmentReactionErrors.delete(messageId);
              const requestId = sendCommand("toggle_message_reaction", { message_id: messageId, emoji });
              if (requestId) developmentReactionRequests.set(requestId, messageId);
              else developmentReactionErrors.set(messageId, "Ikkje tilkopla. Prøv reaksjonen igjen når tilkoplinga er tilbake.");
              refreshDevelopmentPreview();
            },
            composer: composerController.snapshot,
            channelTyping,
            upload: (target, files) => {
              const state = composerController.snapshot(target);
              if (state.disabled || state.busy) return;
              if (target.parentMessageId !== null) void uploadThreadMediaFiles(files);
              else void uploadMediaFiles(files);
            },
            removeMedia: (target, id) => {
              const snapshot = composerController.snapshot(target);
              if (snapshot.disabled || snapshot.busy) return;
              if (target.parentMessageId !== null) {
                if (target.parentMessageId !== activeThreadRootId || hasPendingThreadReply() || composerController.threadReadOnly) return;
                const state = threadComposerState(target.parentMessageId);
                if (!state || state.uploadCount > 0) return;
                state.media = state.media.filter(media => media.id !== id);
                setThreadUploadStatus("Vedlegget er fjerna.");
                renderThreadMediaPreviews();
              } else {
                if (channelComposer.readOnly || (channelUploads.get(target.channelId)?.count ?? 0) > 0) return;
                pendingMedia = pendingMedia.filter(media => media.id !== id || media.channel_id !== target.channelId);
                setUploadStatus("Vedlegget er fjerna.");
                renderMediaPreviews();
              }
            },
            canDeleteMessage: (message) => { if (message.deleted_at) return false; if (message.sender_id===currentParticipantId) return true; const channel=knownChannels.find(c=>c.id===message.channel_id); if (!channel) return false; if (["owner","moderator"].includes(channel.role)) return true; return channel.kind!=="private" && channel.role==="member" && !!channel.circle_id && ["owner","moderator"].includes(knownCircles.get(channel.circle_id)?.role??""); },
            canEditMessage: (message) => message.sender_id === currentParticipantId && !message.deleted_at,
            editMessage: (messageId, body) => { sendCommand("edit_message", { message_id: messageId, body }); },
            deleteMessage: (messageId) => { sendCommand("delete_message", { message_id: messageId }); },
            mentionCandidates: (target) => {
              if (target.channelId !== activeChannelId) return [];
              const channel = knownChannels.find(item => item.id === target.channelId);
              if (channel?.is_direct && !knownChannelUsers.has(target.channelId)) return [];
              const members = new Set((knownChannelUsers.get(target.channelId) ?? []).map(user => user.id));
              return mentionCandidates().filter(user => Boolean(user.handle)).map(user => ({
                id: user.id, name: user.display_name, handle: mentionHandle(user),
                expandsDirect: Boolean(channel?.is_direct && user.id !== currentParticipantId && !members.has(user.id))
              }));
            },
            expandDirect: (target, userId) => {
              if (target.channelId !== activeChannelId) return;
              if (target.parentMessageId !== null && target.parentMessageId !== activeThreadRootId) return;
              const channel = knownChannels.find(item => item.id === target.channelId);
              const members = knownChannelUsers.get(target.channelId) ?? [];
              if (!channel?.is_direct || !knownChannelUsers.has(target.channelId)
                || userId === currentParticipantId || members.some(user => user.id === userId)) return;
              if (!knownUsers.some(user => user.id === userId)) return;
              sendCommand("expand_direct_channel", { channel_id: target.channelId, user_id: userId });
            },
            changeDraft: composerController.changeDraft,
            send: composerController.send,
            returnToComposer: (target) => {
              refreshDevelopmentPreview = () => {};
              developmentPreviewActive = false;
              legacyChannelScroll.viewportRef(messagesEl);
              legacyThreadScroll.viewportRef(threadMessages);
              syncComposerState();
              syncThreadComposer();
              threadPanel.inert = false;
              if (activeThreadRootId && (!target || target.parentMessageId === activeThreadRootId)) {
                if (threadPanel.open && !threadPanel.matches(":modal")) threadPanel.removeAttribute("open");
                if (!threadPanel.open) threadPanel.showModal();
                threadBody.focus({ preventScroll: true });
              } else {
                if (threadPanel.open) threadPanel.close();
                bodyInput.focus({ preventScroll: true });
              }
            }
          });
          captureViewPositions = preview.capturePositions;
          refreshDevelopmentPreview = preview.update;
        }).catch((error: unknown) => console.error("React-førehandsvisinga kunne ikkje opnast", error));
      }
    

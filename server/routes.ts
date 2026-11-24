/**
 * Routes - Domain-Driven Architecture
 *
 * This file imports and registers domain-specific routers.
 * Each router handles its own domain:
 *   - Users: profile, location, Gov.gr verification
 *   - Communities: CRUD, members, merging
 *   - Proposals: lifecycle, amendments, voting
 *   - Amendments: review, rejection, similarity
 *   - Sortition: citizen selection, scoring, synthesis
 *   - Debate: arguments, support/oppose
 *   - Notifications: user & sortition notifications
 *   - Platform: settings, search
 *   - Ballot: PDF validation, signature verification
 *   - Admin: account management
 *   - Analytics: dashboards
 *   - MCP: the platform as tools for an AI assistant (docs/MCP.md)
 *   - Misc: health check, OG images, SEO
 *
 * Authentication routes are handled in auth.ts.
 */

import type { Express } from "express";
import { createServer, type Server } from "http";
import { setupAuth } from "./auth";

// Domain routers
import { registerUsersRoutes } from "./routers/users";
import { registerCommunitiesRoutes } from "./routers/communities";
import { registerProposalsRoutes } from "./routers/proposals";
import { registerProposalOptionRoutes } from "./routers/proposal-options";
import { registerAmendmentsRoutes } from "./routers/amendments";
import { registerSortitionRoutes } from "./routers/sortition";
import { registerDebateRoutes } from "./routers/debate";
import { registerNotificationsRoutes } from "./routers/notifications";
import { registerPlatformRoutes } from "./routers/platform";
import { registerBallotRoutes } from "./routers/ballot";
import { registerAdminRoutes } from "./routers/admin";
import { registerAnalyticsRoutes } from "./routers/analytics";
import { registerEconomyRoutes } from "./routers/economy";
import { registerMediaRoutes } from "./routers/media";
import { registerCommunityMediaRoutes } from "./routers/community-media";
import { registerConstitutionRoutes } from "./routers/constitution";
import { registerCommunityForumRoutes } from "./routers/community-forum";
import { registerLivekitRoutes } from "./routers/livekit";
import { setupLiveKitProxy } from "./utils/livekit-proxy";
import { registerPushRoutes } from "./routers/push";
import { registerEmailPrefsRoutes } from "./routers/email-prefs";
import { registerSurveysRoutes } from "./routers/surveys";
import { registerMiscRoutes } from "./routers/misc";
import { registerDiscoveryRoutes } from "./routers/discovery";
import { registerContentNoticeRoutes } from "./routers/content-notices";
import { registerMcpRoutes } from "./routers/mcp";

/**
 * Register all application routes.
 * @returns HTTP server instance.
 */
export async function registerRoutes(app: Express): Promise<Server> {
  // Setup authentication routes
  setupAuth(app);

  // Register domain routers
  registerUsersRoutes(app);
  registerCommunitiesRoutes(app);
  registerProposalsRoutes(app);
  registerProposalOptionRoutes(app);
  registerAmendmentsRoutes(app);
  registerSortitionRoutes(app);
  registerDebateRoutes(app);
  registerNotificationsRoutes(app);
  registerPlatformRoutes(app);
  registerBallotRoutes(app);
  registerAdminRoutes(app);
  registerAnalyticsRoutes(app);
  registerEconomyRoutes(app);
  registerMediaRoutes(app);
  registerCommunityMediaRoutes(app);
  registerConstitutionRoutes(app);
  registerCommunityForumRoutes(app);
  registerLivekitRoutes(app);
  registerPushRoutes(app);
  registerEmailPrefsRoutes(app);
  registerSurveysRoutes(app);
  registerDiscoveryRoutes(app);
  registerContentNoticeRoutes(app);
  registerMcpRoutes(app);
  registerMiscRoutes(app);

  // Create and return the server
  const server = createServer(app);

  // Proxy /rtc (WebSocket) and /twirp (HTTP) to the local LiveKit SFU
  setupLiveKitProxy(server, app);

  return server;
}

// Library entry point, for products that embed the Context Federation core.
export { CF, type CFHooks, type Ctx, type KnowledgeOp, extensionBlock, SERVER_NAME, SERVER_VERSION } from "./cf.js";
export { Store } from "./store.js";
export { Access } from "./access.js";
export { health } from "./metrics.js";
export { clientLabel } from "./hosted/review.js";
export { addColumn, CORE_MIGRATIONS, type Migration, migrate, schemaVersions } from "./migrations.js";
export { buildServer } from "./mcp.js";
export * from "./types.js";
export { createHostedApp, type HostedOptions } from "./hosted/server.js";
export type { AppNotice } from "./hosted/api.js";
export { CFOAuthProvider, clientLookupFailures, type PendingAuthorization, type StoredConnection } from "./hosted/oauth.js";
export { addMember, addUser, deleteSharedSpace, answerSpaceInvite, invitesForUser, cancelSpaceInvite, checkPassword, createSharedSpace, deleteUser, inviteEmail, soleOwnerships, inviteToSpace, pendingSpaceInvites,
         setPassword, setSpaceRole, sharedSpaceByPath, spaceMembers, spacesForUser } from "./hosted/accounts.js";
export { invitesGone, inviteToSpaces, type OwnedSpace, peopleOf, type Person, type PersonIn, takeOutOfSpaces } from "./hosted/people.js";
export { identitiesForUser, linkIdentity, type Identity, type OidcProviderConfig, PRESETS, providersFromEnv, type SignupPolicy,
         signupPolicyFromEnv, userByVerifiedEmail, userForIdentity, displayName, primaryEmail, verifiedEmails, newUserId } from "./hosted/signin.js";
export { escapeHtml, renderMessage, renderPage } from "./hosted/pages.js";
export { safeReturn, Sessions, type WebSession } from "./hosted/sessions.js";
export { pendingFor } from "./hosted/review.js";
export { type BulkIn, type BulkSelect, selectBulk } from "./write.js";
export { type Bundle, exportBundle, type ImportReport, importBundle } from "./bundle.js";
export { Library, type LibraryLimits } from "./library/store.js";
export { diskUse, type StorageLimits, type StorageWrite } from "./storage.js";
export { SKILL_LIMITS } from "./skills/format.js";
export { skillRecords, skillStorageBytes } from "./skills/store.js";
export { Knowledge, type KnowledgeWrite, storedBytes } from "./knowledge/store.js";
export { KNOWLEDGE_LIMITS } from "./knowledge/types.js";
export { type Embedder, EmbedderUnavailable } from "./embeddings/types.js";
export { cosine, entityText, memoryText, packVector, SemanticIndex, type SemanticIndexOptions } from "./embeddings/index.js";
export { LocalEmbedder, type LocalEmbedderOptions, memAvailableMb } from "./embeddings/local.js";
export { E5_SMALL, diskFreeMb, prepareModel } from "./embeddings/model.js";
export { embeddingsFromEnv, localRuntimeInstalled } from "./embeddings/env.js";
export { Sources, sourcesFromEnv, type SourceInput, type SourceOp, type SourcesOptions, type SourceView } from "./knowledge/sources.js";
export { type CredentialStore, EncryptedCredentialStore, parseSourcesKey, sourcesKeyFromEnv } from "./knowledge/credentials.js";
export type { RunContext, SourceProfile } from "./knowledge/profiles/profile.js";
export { github as githubProfile } from "./knowledge/profiles/github.js";
export { linear as linearProfile } from "./knowledge/profiles/linear.js";
export { SourceError, type DraftingAnswer, type KnowledgeChange, type KnowledgeSource, type RunReport, type UpstreamItem } from "./knowledge/types.js";

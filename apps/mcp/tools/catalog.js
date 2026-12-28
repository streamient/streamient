import { checkpointTools } from './checkpoints.js';
import { emailTools } from './emails.js';
import { gitSyncTools } from './git_sync.js';
import { graphTools } from './graph.js';
import { memoryTools } from './memory.js';
import { noteTools } from './notes.js';
import { applyToolProfile, MCP_TOOL_PROFILES } from './profile.js';
import { projectTools } from './projects.js';
import { MCP_RETRIEVAL_VERSION } from './retrieval.js';
import { urlTools } from './urls.js';
import { vaultFileTools } from './vault-files.js';

/**
 * Build the single Streamient MCP tool catalog used by every transport profile.
 * Keeping composition here lets server registration, CLI coverage, and docs
 * validation observe the same enabled tool set.
 */
export function createMcpToolCatalog(api, {
	defaultProjectId,
	emailFeatureEnabled = true,
	gitSyncFeatureEnabled = true,
	checkpointFeatureEnabled = false,
	projectActivityFeatureEnabled = false,
	toolProfile = MCP_TOOL_PROFILES.FULL,
	retrievalVersion = MCP_RETRIEVAL_VERSION,
} = {}) {
	const tools = {
		...noteTools(api, defaultProjectId, retrievalVersion),
		...memoryTools(api, defaultProjectId, retrievalVersion),
		...(checkpointFeatureEnabled && toolProfile === MCP_TOOL_PROFILES.FULL ? checkpointTools(api) : {}),
		...urlTools(api, defaultProjectId, retrievalVersion),
		...(retrievalVersion >= 1 ? vaultFileTools(api) : {}),
		...(emailFeatureEnabled ? emailTools(api, defaultProjectId, retrievalVersion) : {}),
		...projectTools(api, retrievalVersion, projectActivityFeatureEnabled && toolProfile === MCP_TOOL_PROFILES.FULL),
		...graphTools(api, retrievalVersion),
		...(gitSyncFeatureEnabled ? gitSyncTools(api, defaultProjectId) : {}),
	};
	return applyToolProfile(tools, toolProfile);
}

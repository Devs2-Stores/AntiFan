import { CapabilityError, type CapabilityRequestContext } from '../../shared/control-plane-contracts';
import type { AppConnectors } from '../connectors/app-connectors';
import type { CapabilityCatalogue } from './capability-catalogue';
import { makeBrowserPolicy } from './browser-capabilities';

function authenticatedCaller(context: CapabilityRequestContext) {
  if (!('attachmentId' in context) || typeof context.attachmentId !== 'string' || !context.attachmentId) {
    throw new CapabilityError('POLICY_DENIED', 'Connector access requires an authenticated attachment');
  }
  return context.projectId;
}

export function registerConnectorCapabilities(catalogue: CapabilityCatalogue, service?: AppConnectors) {
  function current() {
    if (!service) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Connector manager unavailable');
    return service;
  }
  catalogue.register({
    name: 'connector.list', description: 'List connector tools granted across this app.', risk: 'read',
    policy: { ...makeBrowserPolicy({effect:'read', risk:'read'}), retentionPolicy:'ephemeral' },
    inputSchema: {type:'object', properties:{}, additionalProperties:false},
    execute: (params: Record<string, unknown>, context) => {
      authenticatedCaller(context);
      if (Object.keys(params).length) throw new CapabilityError('INVALID_ARGUMENT', 'No arguments allowed');
      return current().list();
    },
  });
  catalogue.register({
    name: 'connector.call', description: 'Invoke one granted connector tool, e.g. {provider:"google:s1", tool:"sheets.write", args:{…}}. Multi-account providers take "<service>:<slot>" or "<service>:<email>"; custom MCP servers ask the owner on every call.', risk: 'eval',
    // A replay returns only the settled state: provider data is never served again after the
    // grant that produced it is revoked or the attachment is re-paired.
    policy: { ...makeBrowserPolicy({effect:'destructive-mutation', risk:'eval', timeoutMs:60_000, ownerCancellationBehavior:'abort-immediate'}), retentionPolicy:'ephemeral', recordedVisibility:'redacted' },
    inputSchema: {
      type:'object', properties:{provider:{type:'string'}, tool:{type:'string'}, args:{type:'object'}},
      required:['provider','tool'], additionalProperties:false,
    },
    execute: (params: Record<string, unknown>, context) => {
      const caller = authenticatedCaller(context);
      // The remote tool may commit the moment it is sent: a timeout after this point has an
      // indeterminate effect state, never "interrupted" (which would invite a duplicate call).
      context.control?.setEffectStage('effect-started');
      return current().call(caller, params, context.signal);
    },
  });
}

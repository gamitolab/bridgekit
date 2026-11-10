// Expo config plugin for @gamitolab/bridgekit (entry: ../app.plugin.js).
//
//   "plugins": [
//     ["@gamitolab/bridgekit", { "ios": { "hostProvidesRuntime": true, "targetName": "BrownfieldLib" } }],
//     "@callstack/react-native-brownfield"
//   ]
//
// Without options it only asserts that host-provides-runtime mode is off, which
// is the right default for an Expo app whose RN target is the app itself.
//
// With ios.hostProvidesRuntime (a brownfield RN framework packaged for a native
// host that links the public BridgeKit Swift package):
//   1. Podfile.properties.json gets "bridgekit.hostProvidesRuntime": "true".
//      BridgeKitNitro.podspec reads it (scripts/bridgekit_runtime_mode.rb), so
//      the Podfile is not edited. Same effect as BRIDGEKIT_HOST_PROVIDES_RUNTIME=1.
//   2. The framework target (ios.targetName, default "BrownfieldLib", the
//      @callstack/react-native-brownfield default) links with
//      -Wl,-undefined,dynamic_lookup and keeps $(inherited), so the
//      BKTransport* seam binds from the host at load time.
//
// Every failure throws: a missing target, a target that does not inherit
// OTHER_LDFLAGS, or an unknown option.
//
// Expo runs mods of later plugins first. List this plugin BEFORE the plugin
// that creates the framework target, so this one sees it.

const configPlugins = loadConfigPlugins();
const { withPodfileProperties, withXcodeProject } = configPlugins;

const PROPERTY_KEY = 'bridgekit.hostProvidesRuntime';
const DEFAULT_TARGET_NAME = 'BrownfieldLib';
const DYNAMIC_LOOKUP_FLAG = '-Wl,-undefined,dynamic_lookup';
const INHERITED = '$(inherited)';
const PLUGIN = '@gamitolab/bridgekit';

function loadConfigPlugins() {
  try {
    // The app's own copy, so the plugin matches the Expo SDK in use.
    return require('expo/config-plugins');
  } catch {
    return require('@expo/config-plugins');
  }
}

function fail(message) {
  return new Error(`[${PLUGIN}] ${message}`);
}

function resolveOptions(props) {
  const options = props == null ? {} : props;
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw fail('options must be an object, e.g. { "ios": { "hostProvidesRuntime": true } }.');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'ios') throw fail(`unknown option "${key}". Supported: "ios".`);
  }
  const ios = options.ios == null ? {} : options.ios;
  if (typeof ios !== 'object' || Array.isArray(ios)) {
    throw fail('"ios" must be an object.');
  }
  for (const key of Object.keys(ios)) {
    if (key !== 'hostProvidesRuntime' && key !== 'targetName') {
      throw fail(`unknown option "ios.${key}". Supported: "hostProvidesRuntime", "targetName".`);
    }
  }
  if (ios.hostProvidesRuntime != null && typeof ios.hostProvidesRuntime !== 'boolean') {
    throw fail('"ios.hostProvidesRuntime" must be true or false.');
  }
  const hostProvidesRuntime = ios.hostProvidesRuntime === true;
  if (ios.targetName != null) {
    if (typeof ios.targetName !== 'string' || ios.targetName.trim() === '') {
      throw fail('"ios.targetName" must be a non-empty string.');
    }
    if (!hostProvidesRuntime) {
      throw fail('"ios.targetName" only applies with "ios.hostProvidesRuntime": true.');
    }
  }
  return { hostProvidesRuntime, targetName: ios.targetName ?? DEFAULT_TARGET_NAME };
}

function applyPodfileProperties(properties, hostProvidesRuntime) {
  const next = { ...properties };
  if (hostProvidesRuntime) {
    next[PROPERTY_KEY] = 'true';
  } else {
    // Drop a stale "true" from an earlier prebuild instead of writing "false".
    delete next[PROPERTY_KEY];
  }
  return next;
}

function trimQuotes(value) {
  const text = String(value);
  return text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

function toFlagList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(trimQuotes);
  return trimQuotes(value).split(/\s+/).filter(Boolean);
}

function findTarget(project, targetName) {
  const section = project.pbxNativeTargetSection();
  const entries = Object.entries(section).filter(([key]) => !key.endsWith('_comment'));
  const match = entries.find(([, target]) => trimQuotes(target.name) === targetName);
  if (!match) {
    const names = entries.map(([, target]) => trimQuotes(target.name)).join(', ') || 'none';
    throw fail(
      `iOS target "${targetName}" not found (targets: ${names}). ` +
        'Set "ios.targetName" to your React Native framework target, and list ' +
        `"${PLUGIN}" before the plugin that creates it (Expo runs later plugins' mods first).`,
    );
  }
  return match[1];
}

function buildConfigurationsOf(project, target) {
  const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
  if (!list || !Array.isArray(list.buildConfigurations) || list.buildConfigurations.length === 0) {
    throw fail(`iOS target "${trimQuotes(target.name)}" has no build configurations.`);
  }
  const section = project.pbxXCBuildConfigurationSection();
  return list.buildConfigurations.map(({ value }) => {
    const config = section[value];
    if (!config || !config.buildSettings) {
      throw fail(`build configuration ${value} of "${trimQuotes(target.name)}" is missing.`);
    }
    return config;
  });
}

function applyDynamicLookup(project, targetName) {
  const target = findTarget(project, targetName);
  for (const config of buildConfigurationsOf(project, target)) {
    const settings = config.buildSettings;
    const present = settings.OTHER_LDFLAGS != null;
    const flags = toFlagList(settings.OTHER_LDFLAGS);
    if (present && !flags.includes(INHERITED)) {
      // The pods' xcconfig (which also carries the flag) would be shadowed.
      throw fail(
        `OTHER_LDFLAGS of "${targetName}" (${trimQuotes(config.name)}) does not include ` +
          `${INHERITED}; add it so CocoaPods' linker flags reach the target.`,
      );
    }
    const next = present ? flags : [INHERITED];
    if (!next.includes(DYNAMIC_LOOKUP_FLAG)) next.push(DYNAMIC_LOOKUP_FLAG);
    settings.OTHER_LDFLAGS = next.map((flag) => `"${flag}"`);
  }
  return project;
}

function withBridgeKit(config, props) {
  const { hostProvidesRuntime, targetName } = resolveOptions(props);

  config = withPodfileProperties(config, (podfileConfig) => {
    podfileConfig.modResults = applyPodfileProperties(
      podfileConfig.modResults,
      hostProvidesRuntime,
    );
    return podfileConfig;
  });

  if (hostProvidesRuntime) {
    config = withXcodeProject(config, (xcodeConfig) => {
      applyDynamicLookup(xcodeConfig.modResults, targetName);
      return xcodeConfig;
    });
  }

  return config;
}

module.exports = withBridgeKit;
module.exports.resolveOptions = resolveOptions;
module.exports.applyPodfileProperties = applyPodfileProperties;
module.exports.applyDynamicLookup = applyDynamicLookup;
module.exports.PROPERTY_KEY = PROPERTY_KEY;
module.exports.DEFAULT_TARGET_NAME = DEFAULT_TARGET_NAME;
module.exports.DYNAMIC_LOOKUP_FLAG = DYNAMIC_LOOKUP_FLAG;

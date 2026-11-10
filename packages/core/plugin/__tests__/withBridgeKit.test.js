const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compileModsAsync, withXcodeProject, withPlugins } = require('@expo/config-plugins');
const xcode = require('xcode');

const withBridgeKit = require('../../app.plugin.js');
const {
  resolveOptions,
  applyPodfileProperties,
  applyDynamicLookup,
  PROPERTY_KEY,
  DYNAMIC_LOOKUP_FLAG,
} = withBridgeKit;

const FIXTURE = path.join(__dirname, 'fixtures', 'app.pbxproj');
const PODFILE = "target 'App' do\n  post_install do |installer|\n  end\nend\n";

function loadProject(file = FIXTURE) {
  const project = xcode.project(file);
  project.parseSync();
  return project;
}

function addFrameworkTarget(project, name = 'BrownfieldLib') {
  return project.addTarget(name, 'framework', name).pbxNativeTarget;
}

function ldflagsOf(project, targetName) {
  const section = project.pbxNativeTargetSection();
  const [, target] = Object.entries(section).find(
    ([key, t]) => !key.endsWith('_comment') && t.name.replace(/"/g, '') === targetName,
  );
  const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
  return list.buildConfigurations.map(({ value }) => {
    const flags = project.pbxXCBuildConfigurationSection()[value].buildSettings.OTHER_LDFLAGS;
    return flags == null ? null : [].concat(flags).map((f) => String(f).replace(/"/g, ''));
  });
}

function setLdflags(project, targetName, flags) {
  const target = Object.values(project.pbxNativeTargetSection()).find(
    (t) => typeof t === 'object' && t.name && t.name.replace(/"/g, '') === targetName,
  );
  const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
  for (const { value } of list.buildConfigurations) {
    project.pbxXCBuildConfigurationSection()[value].buildSettings.OTHER_LDFLAGS = flags;
  }
}

describe('resolveOptions', () => {
  it('defaults to host-provides-runtime off and the Callstack target name', () => {
    expect(resolveOptions(undefined)).toEqual({
      hostProvidesRuntime: false,
      targetName: 'BrownfieldLib',
    });
    expect(resolveOptions({ ios: { hostProvidesRuntime: true } })).toEqual({
      hostProvidesRuntime: true,
      targetName: 'BrownfieldLib',
    });
  });

  it('takes a custom target name', () => {
    expect(
      resolveOptions({ ios: { hostProvidesRuntime: true, targetName: 'MyRNFramework' } }),
    ).toEqual({ hostProvidesRuntime: true, targetName: 'MyRNFramework' });
  });

  it.each([
    [{ android: {} }, 'unknown option "android"'],
    [{ ios: { hostProvidesRuntme: true } }, 'unknown option "ios.hostProvidesRuntme"'],
    [{ ios: { hostProvidesRuntime: 'yes' } }, '"ios.hostProvidesRuntime" must be true or false'],
    [{ ios: { hostProvidesRuntime: true, targetName: '' } }, 'must be a non-empty string'],
    [{ ios: { targetName: 'BrownfieldLib' } }, 'only applies with "ios.hostProvidesRuntime": true'],
    [[], 'options must be an object'],
  ])('rejects %j', (props, message) => {
    expect(() => resolveOptions(props)).toThrow(message);
  });
});

describe('applyPodfileProperties', () => {
  it('sets the host-provides-runtime property and keeps the others', () => {
    expect(applyPodfileProperties({ 'expo.jsEngine': 'hermes' }, true)).toEqual({
      'expo.jsEngine': 'hermes',
      [PROPERTY_KEY]: 'true',
    });
  });

  it('removes a stale property when the mode is off', () => {
    expect(applyPodfileProperties({ a: '1', [PROPERTY_KEY]: 'true' }, false)).toEqual({ a: '1' });
  });
});

describe('applyDynamicLookup', () => {
  it('adds the flag with $(inherited) to every configuration of the target', () => {
    const project = loadProject();
    addFrameworkTarget(project);

    applyDynamicLookup(project, 'BrownfieldLib');

    const configs = ldflagsOf(project, 'BrownfieldLib');
    expect(configs).toHaveLength(2);
    for (const flags of configs) {
      expect(flags).toEqual(['$(inherited)', DYNAMIC_LOOKUP_FLAG]);
    }
  });

  it('keeps existing flags and is idempotent', () => {
    const project = loadProject();
    addFrameworkTarget(project);
    setLdflags(project, 'BrownfieldLib', ['"$(inherited)"', '"-ObjC"']);

    applyDynamicLookup(project, 'BrownfieldLib');
    applyDynamicLookup(project, 'BrownfieldLib');

    for (const flags of ldflagsOf(project, 'BrownfieldLib')) {
      expect(flags).toEqual(['$(inherited)', '-ObjC', DYNAMIC_LOOKUP_FLAG]);
    }
  });

  it('accepts OTHER_LDFLAGS written as a single string', () => {
    const project = loadProject();
    addFrameworkTarget(project);
    setLdflags(project, 'BrownfieldLib', '"$(inherited) -ObjC"');

    applyDynamicLookup(project, 'BrownfieldLib');

    for (const flags of ldflagsOf(project, 'BrownfieldLib')) {
      expect(flags).toEqual(['$(inherited)', '-ObjC', DYNAMIC_LOOKUP_FLAG]);
    }
  });

  it('does not touch other targets', () => {
    const project = loadProject();
    addFrameworkTarget(project);
    const before = ldflagsOf(project, 'BridgeKitExpoBrownfield');

    applyDynamicLookup(project, 'BrownfieldLib');

    expect(ldflagsOf(project, 'BridgeKitExpoBrownfield')).toEqual(before);
  });

  it('fails loudly when the target is missing, naming the targets it found', () => {
    const project = loadProject();

    expect(() => applyDynamicLookup(project, 'BrownfieldLib')).toThrow(
      /iOS target "BrownfieldLib" not found \(targets: BridgeKitExpoBrownfield\)/,
    );
  });

  it('fails loudly when OTHER_LDFLAGS drops $(inherited)', () => {
    const project = loadProject();
    addFrameworkTarget(project);
    setLdflags(project, 'BrownfieldLib', ['"-ObjC"']);

    expect(() => applyDynamicLookup(project, 'BrownfieldLib')).toThrow(
      /does not include \$\(inherited\)/,
    );
  });
});

describe('withBridgeKit through the Expo mod compiler', () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-plugin-'));
    const ios = path.join(projectRoot, 'ios');
    fs.mkdirSync(path.join(ios, 'App.xcodeproj'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(ios, 'App.xcodeproj', 'project.pbxproj'));
    fs.writeFileSync(path.join(ios, 'Podfile'), PODFILE);
    fs.writeFileSync(
      path.join(ios, 'Podfile.properties.json'),
      JSON.stringify({ 'expo.jsEngine': 'hermes' }),
    );
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  // Stands in for @callstack/react-native-brownfield, which creates the
  // framework target in its own withXcodeProject mod.
  const withFrameworkTarget = (config) =>
    withXcodeProject(config, (c) => {
      addFrameworkTarget(c.modResults);
      return c;
    });

  const baseConfig = () => ({
    name: 'App',
    slug: 'app',
    ios: { bundleIdentifier: 'com.example.app' },
    _internal: { projectRoot },
  });

  const compile = (config) =>
    compileModsAsync(config, { projectRoot, platforms: ['ios'], assertMissingModProviders: false });

  const readProperties = () =>
    JSON.parse(fs.readFileSync(path.join(projectRoot, 'ios', 'Podfile.properties.json'), 'utf8'));

  it('sets the mode through Podfile.properties.json and links the target, Podfile untouched', async () => {
    const config = withPlugins(baseConfig(), [
      [withBridgeKit, { ios: { hostProvidesRuntime: true } }],
      withFrameworkTarget,
    ]);

    await compile(config);

    expect(readProperties()).toEqual({ 'expo.jsEngine': 'hermes', [PROPERTY_KEY]: 'true' });
    expect(fs.readFileSync(path.join(projectRoot, 'ios', 'Podfile'), 'utf8')).toBe(PODFILE);
    const project = loadProject(path.join(projectRoot, 'ios', 'App.xcodeproj', 'project.pbxproj'));
    for (const flags of ldflagsOf(project, 'BrownfieldLib')) {
      expect(flags).toEqual(['$(inherited)', DYNAMIC_LOOKUP_FLAG]);
    }
  });

  it('fails loudly when listed after the plugin that creates the target', async () => {
    const config = withPlugins(baseConfig(), [
      withFrameworkTarget,
      [withBridgeKit, { ios: { hostProvidesRuntime: true } }],
    ]);

    await expect(compile(config)).rejects.toThrow(/list "@gamitolab\/bridgekit" before the plugin/);
  });

  it('without options leaves the Xcode project alone and keeps the mode off', async () => {
    const pbxproj = path.join(projectRoot, 'ios', 'App.xcodeproj', 'project.pbxproj');
    const before = fs.readFileSync(pbxproj, 'utf8');

    await compile(withPlugins(baseConfig(), [withBridgeKit]));

    expect(readProperties()).toEqual({ 'expo.jsEngine': 'hermes' });
    expect(fs.readFileSync(pbxproj, 'utf8')).toBe(before);
  });
});

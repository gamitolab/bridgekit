# Decides whether the host app provides the public BridgeKit runtime
# (host-provides-runtime mode), for BridgeKitNitro.podspec and
# cocoapods_inject_public_runtime.rb.
#
# Sources, first match wins:
#   1. ENV['BRIDGEKIT_HOST_PROVIDES_RUNTIME'] when set: '1' is on, anything else off.
#   2. "bridgekit.hostProvidesRuntime": "true" in ios/Podfile.properties.json,
#      next to the Podfile. The Expo config plugin (app.plugin.js) writes it,
#      so an Expo app never edits its Podfile for this.

return if defined?(BridgeKitRuntimeMode)

require 'json'

module BridgeKitRuntimeMode
  ENV_KEY = 'BRIDGEKIT_HOST_PROVIDES_RUNTIME'
  PROPERTY_KEY = 'bridgekit.hostProvidesRuntime'

  def self.host_provides_runtime?
    env = ENV[ENV_KEY]
    return env == '1' unless env.nil? || env.empty?

    podfile_properties[PROPERTY_KEY].to_s == 'true'
  end

  def self.podfile_properties
    root = installation_root
    return {} if root.nil?

    path = File.join(root.to_s, 'Podfile.properties.json')
    return {} unless File.exist?(path)

    JSON.parse(File.read(path))
  rescue JSON::ParserError => e
    raise "[BridgeKitNitro] #{path} is not valid JSON: #{e.message}"
  end

  def self.installation_root
    return nil unless defined?(Pod::Config)

    Pod::Config.instance.installation_root
  rescue StandardError
    nil
  end
end

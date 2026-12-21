# ruby packages/core/scripts/__tests__/bridgekit_runtime_mode_test.rb
require 'minitest/autorun'
require 'tmpdir'
require 'json'
require 'fileutils'

# Minimal stand-in for CocoaPods' config, which the helper reads for the
# Podfile directory.
module Pod
  class Config
    class << self
      attr_accessor :root
      def instance
        self
      end

      def installation_root
        root
      end
    end
  end
end

require_relative '../bridgekit_runtime_mode'

class BridgeKitRuntimeModeTest < Minitest::Test
  def setup
    @saved_env = ENV.delete(BridgeKitRuntimeMode::ENV_KEY)
    @dir = Dir.mktmpdir('bk-mode')
    Pod::Config.root = @dir
  end

  def teardown
    ENV[BridgeKitRuntimeMode::ENV_KEY] = @saved_env
    FileUtils.remove_entry(@dir)
  end

  def write_properties(hash)
    File.write(File.join(@dir, 'Podfile.properties.json'), JSON.generate(hash))
  end

  def test_off_without_env_or_properties
    refute BridgeKitRuntimeMode.host_provides_runtime?
  end

  def test_env_one_turns_it_on
    ENV[BridgeKitRuntimeMode::ENV_KEY] = '1'
    assert BridgeKitRuntimeMode.host_provides_runtime?
  end

  def test_podfile_property_turns_it_on
    write_properties('bridgekit.hostProvidesRuntime' => 'true')
    assert BridgeKitRuntimeMode.host_provides_runtime?
  end

  def test_other_property_values_stay_off
    write_properties('bridgekit.hostProvidesRuntime' => 'false')
    refute BridgeKitRuntimeMode.host_provides_runtime?
  end

  def test_env_wins_over_property
    write_properties('bridgekit.hostProvidesRuntime' => 'true')
    ENV[BridgeKitRuntimeMode::ENV_KEY] = '0'
    refute BridgeKitRuntimeMode.host_provides_runtime?
  end

  def test_invalid_json_fails_loudly
    File.write(File.join(@dir, 'Podfile.properties.json'), '{nope')
    error = assert_raises(RuntimeError) { BridgeKitRuntimeMode.host_provides_runtime? }
    assert_match(/is not valid JSON/, error.message)
  end
end

-- The tsa-daemon for bulk.lua (docs.kumomta.com, userguide/trafficshaping/automation), on 127.0.0.1:$TSA_PORT.
local tsa = require 'tsa'
local kumo = require 'kumo'

kumo.on('tsa_init', function()
  tsa.start_http_listener {
    listen = '127.0.0.1:' .. os.getenv 'TSA_PORT',
    trusted_hosts = { '127.0.0.1', '::1' },
  }
end)

local cached_load_shaping_data = kumo.memoize(kumo.shaping.load, {
  name = 'tsa_load_shaping_data',
  ttl = '5 minutes',
  capacity = 4,
})

kumo.on('tsa_load_shaping_data', function()
  return cached_load_shaping_data { '/opt/kumomta/etc/policy/shaping.toml' }
end)

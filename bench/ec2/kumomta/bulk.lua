-- KumoMTA for the bulk outbound comparison (docs.kumomta.com only; ../../../docs/BENCHMARKS-BULK.md). HTTP injection,
-- MX delivery to the simulated ISP, the shaping helper with traffic shaping automation (tsa-daemon), LocalDisk spool
-- with flush (syncs before the inject response, as in init.lua). shaping.toml is written by bench/bulk/profile.ts.
local kumo = require 'kumo'
local shaping = require 'policy-extras.shaping'

local bind = os.getenv 'BIND'
local http_port = os.getenv 'HTTP_PORT'
local tsa = 'http://127.0.0.1:' .. os.getenv 'TSA_PORT'
local retry = os.getenv 'RETRY_INTERVAL'
local min_free_space = os.getenv 'MIN_FREE_SPACE' or '10%'
local trusted = {}
for cidr in string.gmatch(os.getenv 'TRUSTED_HOSTS', '[^,]+') do
  table.insert(trusted, cidr)
end

-- no_default_files: only the bench's shaping.toml, the same limits Haraka v4 gets (not the shipped defaults)
local shaper = shaping:setup_with_automation {
  publish = { tsa },
  subscribe = { tsa },
  no_default_files = true,
  extra_files = { '/opt/kumomta/etc/policy/shaping.toml' },
}

kumo.on('init', function()
  kumo.dns.set_mta_sts_enabled(false)

  kumo.start_http_listener {
    listen = bind .. ':' .. http_port,
    trusted_hosts = trusted,
  }

  for _, name in ipairs { 'data', 'meta' } do
    kumo.define_spool {
      name = name,
      path = '/var/spool/kumomta/' .. name,
      kind = 'LocalDisk',
      flush = true,
      min_free_space = min_free_space,
    }
  end

  shaper.setup_publish()
end)

kumo.on('get_egress_path_config', shaper.get_egress_path_config)

-- A constant retry interval, as Haraka v4's schedule in the same scenario.
kumo.on('get_queue_config', function(domain, tenant, campaign, routing_domain)
  return kumo.make_queue_config {
    retry_interval = retry,
    max_retry_interval = retry,
  }
end)

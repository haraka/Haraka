-- KumoMTA bench relay (docs.kumomta.com only). Settings and their reasons are in ../COMPETITORS.md.
local kumo = require 'kumo'

local bind = os.getenv 'BIND'
local smtp_port = os.getenv 'SMTP_PORT'
local http_port = os.getenv 'HTTP_PORT'
local sink = '[' .. os.getenv 'SINK_HOST' .. ']'
local sink_port = tonumber(os.getenv 'SINK_PORT')
local outbound_concurrency = tonumber(os.getenv 'OUTBOUND_CONCURRENCY')
-- define_spool/flush asks for a flush after each spool write. Observed with strace: LocalDisk then fdatasyncs data and
-- meta before 250; RocksDB writes its WAL without any sync before 250 (see ../COMPETITORS.md).
local flush = os.getenv 'SPOOL_FLUSH' ~= 'false'
-- Documented default '10%'; the local smoke test overrides it on a nearly full laptop disk.
local min_free_space = os.getenv 'MIN_FREE_SPACE' or '10%'

kumo.on('init', function()
  kumo.dns.set_mta_sts_enabled(false)

  kumo.start_esmtp_listener {
    listen = bind .. ':' .. smtp_port,
    hostname = 'kumomta.bench.test',
    relay_hosts = { '0.0.0.0/0', '::/0' },
    tls_certificate = '/etc/kumo-tls/cert.pem',
    tls_private_key = '/etc/kumo-tls/key.pem',
    max_messages_per_connection = 1000000,
    max_recipients_per_message = 1000,
    max_message_size = 104857600,
    deferred_spool = false,
  }

  -- Metrics and the admin API (kcli); trusted_hosts defaults to localhost.
  kumo.start_http_listener {
    listen = bind .. ':' .. http_port,
  }

  local kind = os.getenv 'SPOOL_KIND' or 'RocksDB'
  local rocks_params = kind == 'RocksDB' and { increase_parallelism = kumo.available_parallelism() } or nil
  for _, name in ipairs { 'data', 'meta' } do
    kumo.define_spool {
      name = name,
      path = '/var/spool/kumomta/' .. name .. '-' .. kind,
      kind = kind,
      flush = flush,
      min_free_space = min_free_space,
      rocks_params = rocks_params,
    }
  end
end)

kumo.on('smtp_server_rcpt_to', function(recipient)
  if recipient.domain ~= 'example.com' then
    kumo.reject(550, '5.7.1 relay not permitted')
  end
end)

-- faq/relay_to_smarthost: an IP-literal routing domain sends every message to the sink without MX lookups.
kumo.on('smtp_server_message_received', function(msg)
  msg:set_meta('routing_domain', sink)
end)

kumo.on('get_queue_config', function(domain, tenant, campaign, routing_domain)
  return kumo.make_queue_config {}
end)

kumo.on('get_egress_path_config', function(routing_domain, egress_source, site_name)
  return kumo.make_egress_path {
    smtp_port = sink_port,
    connection_limit = outbound_concurrency,
    enable_tls = 'OpportunisticInsecure',
    -- The default treats loopback as a mail loop; the local smoke test's sink is on 127.0.0.1.
    prohibited_hosts = {},
  }
end)

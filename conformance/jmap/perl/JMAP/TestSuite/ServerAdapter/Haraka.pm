package JMAP::TestSuite::ServerAdapter::Haraka;
# Server adapter for conformance/jmap/server.ts: every account is a fresh user from its admin endpoint.
use Moose;
with 'JMAP::TestSuite::ServerAdapter';

use HTTP::Request;
use JSON qw(decode_json);
use LWP::UserAgent;

has base_uri  => (is => 'ro', required => 1);
has admin_uri => (is => 'ro', required => 1);

sub _create_account {
  my ($self) = @_;
  my $admin = $self->admin_uri =~ s{/\z}{}r;
  my $req = HTTP::Request->new(POST => "$admin/accounts");
  $req->header('Content-Type' => 'application/json');
  $req->content('{}');
  my $res = LWP::UserAgent->new->request($req);
  die "creating an account at $admin failed: " . $res->status_line . "\n" unless $res->is_success;
  my $account = decode_json($res->decoded_content);
  return JMAP::TestSuite::Account::Haraka->new({
    server    => $self,
    accountId => $account->{accountId},
    username  => $account->{username},
    password  => $account->{password},
  });
}

sub any_account      { $_[0]->_create_account }
sub pristine_account { $_[0]->_create_account }

package JMAP::TestSuite::Account::Haraka {
  use Moose;
  with 'JMAP::TestSuite::Account';

  use JSON qw(decode_json);
  use LWP::UserAgent;
  use MIME::Base64 qw(encode_base64);
  use JMAP::TestSuite::JMAP::Tester::WithSugar;

  has username => (is => 'ro', required => 1);
  has password => (is => 'ro', required => 1);

  sub authenticated_tester {
    my ($self) = @_;
    my $base  = $self->server->base_uri =~ s{/\z}{}r;
    my $creds = encode_base64($self->username . ':' . $self->password, '');

    my $lwp = LWP::UserAgent->new;
    $lwp->default_header(Authorization => "Basic $creds");
    my $res = $lwp->get("$base/.well-known/jmap");
    die "fetching the session for " . $self->username . " failed: " . $res->status_line . "\n"
      unless $res->is_success;
    my $session = decode_json($res->decoded_content);

    my $account_id = $self->accountId;
    my $tester = JMAP::TestSuite::JMAP::Tester::WithSugar->new({
      api_uri            => $session->{apiUrl},
      authentication_uri => "$base/.well-known/jmap",
      upload_uri         => $session->{uploadUrl} =~ s/\{accountId\}/$account_id/r,
      download_uri       => $session->{downloadUrl},
    });
    $tester->ua->set_default_header(Authorization => "Basic $creds");
    $tester->default_using([ sort keys %{ $session->{capabilities} } ]);
    return $tester;
  }

  no Moose;
  __PACKAGE__->meta->make_immutable;
}

no Moose;
__PACKAGE__->meta->make_immutable;

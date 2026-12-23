# Generated during apply and written straight to Secrets Manager. The values are in no plan, state
# file or output. A new value is generated on every run and ignored, because the version below stays 1.
# Never raise it for the master key: every stored site secret would become unreadable.
ephemeral "random_bytes" "secret" {
  for_each = local.generated_secrets
  length   = 32
}

resource "aws_secretsmanager_secret" "this" {
  for_each    = local.generated_secrets
  name_prefix = "${var.name}-${each.key}-"
  description = each.value
  kms_key_id  = var.kms_key_arn
}

resource "aws_secretsmanager_secret_version" "this" {
  for_each                 = local.generated_secrets
  secret_id                = aws_secretsmanager_secret.this[each.key].id
  secret_string_wo         = each.key == "master-key" ? ephemeral.random_bytes.secret[each.key].base64 : ephemeral.random_bytes.secret[each.key].hex
  secret_string_wo_version = 1
}

# Read back, not passed along, so that a half-finished apply can be repeated: the database always
# gets the password that was stored.
ephemeral "aws_secretsmanager_secret_version" "database_password" {
  secret_id = aws_secretsmanager_secret_version.this["database-password"].secret_id
}

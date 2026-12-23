# Plans with the real AWS provider, which checks every argument itself. A first plan makes no calls
# to AWS, so the credentials can be fake.
provider "aws" {
  region                      = "eu-west-1"
  access_key                  = "fake"
  secret_key                  = "fake"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
}

variables {
  image                    = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/agent-sites:0.1.0"
  app_host                 = "sites.example.com"
  sites_host               = "example-sites.com"
  vpc_id                   = "vpc-1"
  load_balancer_subnet_ids = ["subnet-a", "subnet-b"]
  private_subnet_ids       = ["subnet-c", "subnet-d"]
}

run "plans" {
  command = plan
}

run "plans_with_every_option" {
  command = plan

  variables {
    internal          = true
    allowed_cidrs     = ["10.0.0.0/8", "172.16.0.0/12"]
    kms_key_arn       = "arn:aws:kms:eu-west-1:123456789012:key/11111111-2222-3333-4444-555555555555"
    database_multi_az = true
    cpu_architecture  = "ARM64"
    oidc = {
      issuer            = "https://login.example.com"
      client_id         = "client"
      client_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:oidc-AbCdEf"
    }
  }
}

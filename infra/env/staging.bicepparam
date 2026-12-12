using '../main.bicep'

// Non-secret configuration for the staging environment.
// The M2M client secret is read from an environment variable at deploy time - never committed:
//   export AUTH0_M2M_CLIENT_SECRET='<secret>'   (see infra/deploy.sh)
param environmentName = 'staging'
param location = 'uaenorth'
param cosmosLocation = 'polandcentral' // UAE North + Switzerland North had no Cosmos capacity
param auth0Domain = 'dev-e6so34eh1ynlnqqr.us.auth0.com'
param auth0Audience = 'https://cdl-api'
param auth0M2mClientId = 'tT08hvv55am88MawLOfOIMQOaRouAurb'
param auth0M2mClientSecret = readEnvironmentVariable('AUTH0_M2M_CLIENT_SECRET')
param alertEmail = 'G6610094@live.tees.ac.uk'
param maxScaleOutInstances = 5

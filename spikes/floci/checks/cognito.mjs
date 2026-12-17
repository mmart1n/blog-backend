import {
  AdminAddUserToGroupCommand,
  AdminConfirmSignUpCommand,
  CognitoIdentityProviderClient,
  CreateGroupCommand,
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
  GlobalSignOutCommand,
  InitiateAuthCommand,
  SignUpCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { ENDPOINT, assert, clientConfig, runChecks, unique } from './lib.mjs';

const cognito = new CognitoIdentityProviderClient(clientConfig);
const password = 'Sup3r-Secret-Pass!';
const state = {};

export const run = () =>
  runChecks('cognito', [
    [
      'create user pool and app client (refresh validity 365 days)',
      async () => {
        const pool = await cognito.send(
          new CreateUserPoolCommand({
            PoolName: unique('spike-pool'),
            AutoVerifiedAttributes: ['email'],
            UsernameAttributes: ['email'],
          }),
        );
        state.poolId = pool.UserPool.Id;
        const client = await cognito.send(
          new CreateUserPoolClientCommand({
            UserPoolId: state.poolId,
            ClientName: 'spike-client',
            GenerateSecret: false,
            ExplicitAuthFlows: [
              'ALLOW_USER_PASSWORD_AUTH',
              'ALLOW_REFRESH_TOKEN_AUTH',
            ],
            RefreshTokenValidity: 365,
            AccessTokenValidity: 60,
            IdTokenValidity: 60,
            TokenValidityUnits: {
              RefreshToken: 'days',
              AccessToken: 'minutes',
              IdToken: 'minutes',
            },
          }),
        );
        state.clientId = client.UserPoolClient.ClientId;
        assert(
          client.UserPoolClient.RefreshTokenValidity === 365,
          'RefreshTokenValidity not stored as 365',
        );
        return state.poolId;
      },
    ],
    [
      'sign up, unconfirmed user cannot log in',
      async () => {
        state.email = `${unique('user')}@example.com`;
        await cognito.send(
          new SignUpCommand({
            ClientId: state.clientId,
            Username: state.email,
            Password: password,
            UserAttributes: [{ Name: 'email', Value: state.email }],
          }),
        );
        try {
          await cognito.send(
            new InitiateAuthCommand({
              ClientId: state.clientId,
              AuthFlow: 'USER_PASSWORD_AUTH',
              AuthParameters: { USERNAME: state.email, PASSWORD: password },
            }),
          );
        } catch (error) {
          assert(
            error.name === 'UserNotConfirmedException',
            `expected UserNotConfirmedException, got ${error.name}`,
          );
          return 'UserNotConfirmedException';
        }
        throw new Error('unconfirmed user was able to log in');
      },
    ],
    [
      'admin confirm, add to group "admin", login returns tokens',
      async () => {
        await cognito.send(
          new AdminConfirmSignUpCommand({
            UserPoolId: state.poolId,
            Username: state.email,
          }),
        );
        await cognito.send(
          new CreateGroupCommand({
            UserPoolId: state.poolId,
            GroupName: 'admin',
          }),
        );
        await cognito.send(
          new AdminAddUserToGroupCommand({
            UserPoolId: state.poolId,
            Username: state.email,
            GroupName: 'admin',
          }),
        );
        const out = await cognito.send(
          new InitiateAuthCommand({
            ClientId: state.clientId,
            AuthFlow: 'USER_PASSWORD_AUTH',
            AuthParameters: { USERNAME: state.email, PASSWORD: password },
          }),
        );
        const result = out.AuthenticationResult;
        assert(
          result?.IdToken && result.AccessToken && result.RefreshToken,
          'missing id/access/refresh token',
        );
        state.tokens = result;
      },
    ],
    [
      'id token carries cognito:groups and an issuer URL',
      async () => {
        const claims = decodeJwt(state.tokens.IdToken);
        assert(
          Array.isArray(claims['cognito:groups']) &&
            claims['cognito:groups'].includes('admin'),
          `groups claim: ${JSON.stringify(claims['cognito:groups'])}`,
        );
        state.issuer = claims.iss;
        return `iss=${claims.iss}`;
      },
    ],
    [
      'JWKS endpoint verifies the token signature',
      async () => {
        // The issuer follows FLOCI_HOSTNAME (e.g. http://floci:4566/<pool> inside compose), which the
        // host cannot resolve. Fetch the keys from the reachable endpoint, but still verify the
        // `iss` claim exactly as issued.
        const jwks = createRemoteJWKSet(
          new URL(
            `${ENDPOINT}${new URL(state.issuer).pathname}/.well-known/jwks.json`,
          ),
        );
        const { payload } = await jwtVerify(state.tokens.IdToken, jwks, {
          issuer: state.issuer,
        });
        assert(
          payload.aud === state.clientId ||
            payload.client_id === state.clientId,
          'audience mismatch',
        );
      },
    ],
    [
      'REFRESH_TOKEN_AUTH issues a new access token',
      async () => {
        const out = await cognito.send(
          new InitiateAuthCommand({
            ClientId: state.clientId,
            AuthFlow: 'REFRESH_TOKEN_AUTH',
            AuthParameters: { REFRESH_TOKEN: state.tokens.RefreshToken },
          }),
        );
        assert(
          out.AuthenticationResult?.AccessToken,
          'no access token from refresh',
        );
      },
    ],
    [
      'GlobalSignOut revokes the refresh token',
      async () => {
        await cognito.send(
          new GlobalSignOutCommand({ AccessToken: state.tokens.AccessToken }),
        );
        try {
          await cognito.send(
            new InitiateAuthCommand({
              ClientId: state.clientId,
              AuthFlow: 'REFRESH_TOKEN_AUTH',
              AuthParameters: { REFRESH_TOKEN: state.tokens.RefreshToken },
            }),
          );
        } catch (error) {
          return error.name;
        }
        throw new Error('refresh token still worked after GlobalSignOut');
      },
    ],
  ]);

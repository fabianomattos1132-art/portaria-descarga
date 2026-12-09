# Portaria — aviso de chegada de motoristas

O motorista escaneia o QR Code, preenche o formulário e você recebe o aviso no PC e no celular.

## O que o sistema faz

- **Motorista** (abre pelo QR Code ou instala na tela inicial): preenche Fornecedor, Nome, Telefone e Placa. Data e hora são registradas automaticamente pelo servidor (horário de Brasília).
- **Você** (painel em `/admin`, protegido por senha): vê os motoristas em tempo real, com som, e recebe notificação no PC e no celular mesmo com o painel fechado. Pode ligar/mandar WhatsApp para o motorista, **Liberar para descarga** e **Finalizar recebimento**.
- **Botão "Não vou esperar — vou embora"** no celular do motorista: você recebe um aviso de alta prioridade (som mais grave) dizendo que ele saiu sem descarregar. O painel marca o cartão em vermelho.
- **QR Code** pronto no painel, com botão para imprimir o cartaz da guarita.

## Como colocar no ar (Render.com)

1. Crie um repositório no GitHub e envie esta pasta (sem `node_modules` e sem `data`).
2. Em render.com: **New → Web Service**, escolha o repositório.
   - Build Command: `npm install`
   - Start Command: `npm start`
3. Em **Environment**, adicione:
   - `ADMIN_PASSWORD` = a senha do seu painel (obrigatória)
   - `PUBLIC_URL` = o endereço que o Render der (ex.: `https://portaria-mercado.onrender.com`)
   - `VAPID_PUBLIC` e `VAPID_PRIVATE` = chaves de notificação. Para gerar, rode uma vez no seu PC: `npx web-push generate-vapid-keys`
4. Abra `https://SEU-ENDERECO/admin`, entre com a senha e imprima o QR Code.

### Ativar os avisos
- **PC (Chrome/Edge):** abra `/admin`, clique em **Ativar avisos neste aparelho** e permita.
- **Android:** abra `/admin` no Chrome, ative os avisos e use **Instalar app / Adicionar à tela inicial**.
- **iPhone:** abra `/admin` no Safari → Compartilhar → **Adicionar à Tela de Início**, abra pelo ícone criado e só então ative os avisos (exige iOS 16.4 ou superior).

### Aviso extra opcional (ntfy)
Se quiser um segundo canal de alerta, instale o app gratuito **ntfy** no celular, assine um nome de tópico difícil de adivinhar e defina `NTFY_TOPIC` com esse nome.

## Cuidados importantes

- **Plano gratuito do Render:** o servidor "dorme" após uns 15 min sem uso, e o primeiro motorista pode esperar cerca de 50 segundos para o formulário abrir. O disco também é temporário, então o **histórico é apagado** quando o serviço reinicia. Para uso diário no supermercado, o plano pago básico (cerca de US$ 7/mês) com disco persistente (`DATA_DIR`) resolve os dois problemas.
- Guarde `ADMIN_PASSWORD` com segurança: quem tem a senha vê os dados de telefone dos motoristas.
- Os telefones dos motoristas são dados pessoais (LGPD). Os registros são apagados automaticamente depois de 30 dias.

## Testar no seu computador

```
npm install
ADMIN_PASSWORD=minhasenha npm start
```
Abra http://localhost:3000 (motorista) e http://localhost:3000/admin (painel).
